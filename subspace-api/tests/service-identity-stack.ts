import { expect } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { dirname, join } from "node:path";
import pg from "pg";
import { Effect, Exit, Layer, Scope } from "effect";
import { server } from "../src/api";
import { config } from "../src/config";
import { sqliteRuntimeLayer } from "../src/db/sqlite-runtime";
import { bootstrapOwner, deviceChoice } from "../src/pairing-owner";
import { storage } from "../src/storage";
import { agentKey, deviceToken } from "./certificates";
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
  const request = (path: string, token?: string, body?: unknown) =>
    fetch(`${audience}/api/v1${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    });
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
  return { fixture, audience, request, asOwner, owner, own, other, key, env, close };
}
