import { expect } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { dirname, join } from "node:path";
import pg from "pg";
import { Effect, Exit, Layer, Scope } from "effect";
import { server } from "../src/api";
import { config } from "../src/config";
import { sqliteRuntimeLayer } from "../src/db/sqlite-runtime";
import { eq } from "drizzle-orm";
import { Database, databaseLayer } from "../src/db";
import { keyOnlySubject, signedInAs } from "../src/identity";
import type { Caller } from "../src/people";
import { users } from "../src/schema";
import type { Restoration } from "../src/stores/service-agents/contract";
import { serviceAgentStorePostgres } from "../src/stores/service-agents/postgres";
import { bootstrapOwner, deviceChoice } from "../src/pairing-owner";
import { storage } from "../src/storage";
import { agentKey, deviceToken, type AgentKey } from "./certificates";
import { canonicalName } from "../src/usernames";
import { isolatedSqliteDatabase } from "./local-sqlite";

const root = join(import.meta.dir, "..");

/**
 * scripts/service-identities.ts with env's database settings, as a deployment runs it: its exit and
 * its JSON line.
 */
export function serviceIdentitiesCommand(
  command: string,
  env: Record<string, string>,
  args: readonly string[] = [],
) {
  const done = Bun.spawnSync(["bun", "scripts/service-identities.ts", command, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  const out = done.stdout.toString().trim();
  return {
    exit: done.exitCode,
    output: out ? JSON.parse(out) : null,
    error: done.stderr.toString(),
  };
}

/**
 * Turns the switch on, for tests only. The shipped code has no operation that does
 * (service-identity-artifact.test.ts): turning it on needs proof this release cannot validate.
 * Fails when the row is missing.
 */
export async function enableServiceIdentitiesForTest(env: Record<string, string>) {
  const statement =
    "UPDATE service_identity_switch SET enabled = true WHERE id = 1 AND NOT enabled";
  const present = "SELECT enabled FROM service_identity_switch WHERE id = 1";
  if (env.DATABASE_BACKEND === "sqlite") {
    const file = new SqliteFile(env.SQLITE_DATABASE_PATH!);
    try {
      file.run(statement.replace("true", "1"));
      if (!file.query(present).get()) throw new Error("The switch row is missing.");
    } finally {
      file.close();
    }
    return;
  }
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(statement);
    if (!(await client.query(present)).rowCount) throw new Error("The switch row is missing.");
  } finally {
    await client.end();
  }
}

/** Direct SQL fixture for a previously active service identity. Never changes the switch. */
export async function seedServiceIdentityForTest(
  env: Record<string, string>,
  values: {
    name: string;
    fleet: string;
    projectId: string;
    createdById: string;
    assigneeId?: string;
    key: AgentKey;
  },
) {
  const { name, fleet, projectId, createdById, assigneeId = createdById, key } = values;
  const agentId = crypto.randomUUID();
  const credentialId = crypto.randomUUID();
  const sqlite = env.DATABASE_BACKEND === "sqlite";
  // SQLite stores the normalised lookup name; PostgreSQL derives it from display_name.
  const user = `INSERT INTO users (id, organisation_id, subject, display_name, agent_rank,
      agent_fleet, agent_fleet_id, agent_model, registered_by_id${sqlite ? ", agent_name_key" : ""})
    SELECT $1, p.organisation_id, $2, $3, 'crew', f.slug, f.id, 'example-model', $4${sqlite ? ", $7" : ""}
    FROM projects p JOIN fleets f ON f.organisation_id = p.organisation_id
    WHERE p.id = $5 AND f.slug = $6 RETURNING organisation_id`;
  const userParams = [agentId, keyOnlySubject(agentId), name, createdById, projectId, fleet];
  if (sqlite) userParams.push(canonicalName(name));
  const confinement = `INSERT INTO service_agents (organisation_id, user_id, project_id, assignee_id, created_by_id)
    VALUES ($1, $2, $3, $4, $5)`;
  const credential = `INSERT INTO agent_credentials (organisation_id, user_id, id, fingerprint,
      algorithm, certificate, public_key, scopes, created_by_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`;
  const keyParams = [
    credentialId,
    key.fingerprint,
    key.alg,
    key.certificate,
    key.publicKey.export({ type: "spki", format: "pem" }).toString(),
    sqlite ? '["decisions"]' : "{decisions}",
    createdById,
  ];
  let organisationId: string;
  if (sqlite) {
    const file = new SqliteFile(env.SQLITE_DATABASE_PATH!);
    // Bun SQLite binds positional arguments in first-occurrence order, not $n order.
    const binding = Object.fromEntries(userParams.map((value, i) => [`$${i + 1}`, value]));
    try {
      file.run("PRAGMA foreign_keys = ON");
      organisationId = file
        .transaction(() => {
          const row = file.query<{ organisation_id: string }, [typeof binding]>(user).get(binding);
          if (!row) throw new Error("Missing service fixture project or fleet");
          const org = row.organisation_id;
          file.run(confinement, [org, agentId, projectId, assigneeId, createdById]);
          file.run(credential, [org, agentId, ...keyParams]);
          return org;
        })
        .immediate();
    } finally {
      file.close();
    }
  } else {
    const client = new pg.Client({ connectionString: env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      const {
        rows: [row],
      } = await client.query<{ organisation_id: string }>(user, userParams);
      if (!row) throw new Error("Missing service fixture project or fleet");
      organisationId = row.organisation_id;
      await client.query(confinement, [
        organisationId,
        agentId,
        projectId,
        assigneeId,
        createdById,
      ]);
      await client.query(credential, [organisationId, agentId, ...keyParams]);
      await client.query("COMMIT");
    } finally {
      await client.end();
    }
  }
  return {
    agentId,
    credentialId,
    organisationId,
    fingerprint: key.fingerprint,
    projectId,
    assigneeId,
    key,
  };
}

/**
 * An API on a fresh SQLite file, paired to its owner's device, with the fleet "example" and the
 * projects UPD and OTH. The service identity switch is as the migration leaves it: off.
 */
export async function sqliteServiceStack() {
  const fixture = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const main = probe.port!;
  probe.stop(true);
  const audience = `http://127.0.0.1:${main}`;
  const device = agentKey("p256");
  const key = agentKey();
  /** A GET, or a write of its JSON body with the method it names. */
  const send = (
    path: string,
    token: string | undefined,
    write?: { readonly method: "POST" | "PUT"; readonly body: unknown },
  ) =>
    fetch(`${audience}/api/v1${path}`, {
      ...(write
        ? { method: write.method, body: JSON.stringify(write.body) }
        : { method: "GET" as const }),
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(write ? { "Content-Type": "application/json" } : {}),
      },
      signal: AbortSignal.timeout(2000),
    });
  /** A GET without a body, a POST with one. */
  const request = (path: string, token?: string, body?: unknown) =>
    send(path, token, body === undefined ? undefined : { method: "POST", body });
  const put = (path: string, token: string, body: unknown) =>
    send(path, token, { method: "PUT", body });
  const { invite, owner } = await Effect.runPromise(
    bootstrapOwner({
      externalOrganisation: "sqlite-service-identity",
      displayName: "Example owner",
      email: "owner@example.com",
      lifetime: 3600,
      devices: deviceChoice({}),
      reserved: new Set(),
    }).pipe(Effect.provide(sqliteRuntimeLayer(fixture.path))),
  );
  const settings = config({
    DATABASE_BACKEND: "sqlite",
    SQLITE_DATABASE_PATH: fixture.path,
    PORT: String(main),
    AUTH_PROVIDERS: "pairing",
    AGENT_TOKEN_AUDIENCE: audience,
  });
  await Effect.runPromise(
    Layer.buildWithScope(
      server(settings, null, {
        store: storage({ STORAGE_PATH: join(dirname(fixture.path), "blobs") }),
      }),
      scope,
    ),
  );
  const paired = await request("/pairing/redeem", undefined, {
    invite: invite.token,
    certificate: device.certificate,
  });
  expect(paired.status).toBe(201);
  const asOwner = async (path: string, body?: unknown) =>
    request(path, await deviceToken(device, audience), body);
  const putAsOwner = async (path: string, body: unknown) =>
    put(path, await deviceToken(device, audience), body);
  expect(
    (
      await asOwner("/fleets", {
        name: "Example Fleet",
        slug: "example",
        ircHost: "irc.example.com",
        ircPort: 6697,
        ircTls: true,
      })
    ).status,
  ).toBe(201);
  const projectIds: string[] = [];
  for (const projectKey of ["UPD", "OTH"]) {
    const project = await asOwner("/projects", { key: projectKey, name: projectKey });
    expect(project.status).toBe(201);
    projectIds.push(((await project.json()) as { id: string }).id);
  }
  const [own, other] = projectIds as [string, string];
  const close = async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.drop();
  };
  const env = { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: fixture.path };
  /** Another active member of the owner's organisation, a person with only the columns it needs; its ID. */
  const member = (username: string) => {
    const file = new SqliteFile(fixture.path);
    try {
      const id = crypto.randomUUID();
      file.run(
        `INSERT INTO users (id, organisation_id, subject, display_name, username, role, active)
         SELECT ?, organisation_id, ?, ?, ?, 'member', 1 FROM users WHERE id = ?`,
        [id, `member-${id}`, username, username, owner.id],
      );
      return id;
    } finally {
      file.close();
    }
  };
  return {
    fixture,
    audience,
    request,
    put,
    asOwner,
    putAsOwner,
    owner,
    own,
    other,
    key,
    env,
    member,
    close,
  };
}

/** Simulate an administrator request signed in before the organisation lock is taken. */
export function restoreAsAdministrator(
  url: string,
  application: string,
  id: string,
  payload: Restoration,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Database;
      const [row] = yield* db.select().from(users).where(eq(users.id, id));
      if (row?.tokenRole !== "admin")
        throw new Error("Expected an administrator before restoration");
      const caller: Caller = {
        ...signedInAs(row, "token", row.tokenRole),
        tokenExpiresAt: Date.now() + 60_000,
      };
      return yield* Effect.result(
        serviceAgentStorePostgres(db).restoreServiceAgent(caller, payload),
      );
    }).pipe(Effect.provide(databaseLayer(url, 1, application))),
  );
}
