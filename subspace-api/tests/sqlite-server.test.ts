import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { Effect, Exit, Layer, Result, Scope } from "effect";
import { server } from "../src/api";
import { mintDevToken } from "../src/auth";
import { config } from "../src/config";
import { openSqlite } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { sqliteRuntimeLayer } from "../src/db/sqlite-runtime";
import {
  fleets,
  initiativeMemberships,
  initiatives,
  organisations,
  users,
} from "../src/db/sqlite-schema";
import { bootstrapOwner, deviceChoice } from "../src/pairing-owner";
import { storage } from "../src/storage";
import { agentKey, agentToken, deviceToken } from "./certificates";
import { entraTenant, workosEnvironment } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

function port() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const bound = probe.port;
  probe.stop(true);
  if (bound === undefined) throw new Error("The loopback listener has no port.");
  return bound;
}

function options(path: string, main: number, agent: number) {
  return config({
    DATABASE_BACKEND: "sqlite",
    SQLITE_DATABASE_PATH: path,
    NODE_ENV: "development",
    AUTH_PROVIDERS: "dev",
    ENABLE_DEV_AUTH: "true",
    PORT: String(main),
    AGENT_PORT: String(agent),
    AGENT_ORGANISATION: "dev:sqlite-server",
  });
}

const fixtureStorage = (path: string) => storage({ STORAGE_PATH: join(dirname(path), "blobs") });

function request(bound: number, path: string, token?: string, body?: unknown) {
  return fetch(`http://127.0.0.1:${bound}/api/v1${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
}

test("both listeners serve health from the selected SQLite file without PostgreSQL settings", async () => {
  const fixture = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const main = port();
  const agent = port();
  try {
    await Effect.runPromise(
      Layer.buildWithScope(
        server(options(fixture.path, main, agent), null, { store: fixtureStorage(fixture.path) }),
        scope,
      ),
    );
    for (const bound of [main, agent]) {
      const health = await fetch(`http://127.0.0.1:${bound}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: "ok" });
    }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.drop();
  }
});

test("a committed SQLite membership grant reaches an access-only HTTP stream", async () => {
  const fixture = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const main = port();
  const organisationId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const viewerId = crypto.randomUUID();
  const initiativeId = crypto.randomUUID();
  const signingKey = crypto.getRandomValues(new Uint8Array(32));
  const externalId = "sqlite-scoped-stream";
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(fixture.path);
          yield* db.insert(organisations).values({
            id: organisationId,
            provider: "dev",
            externalId,
            initiativeAccessMode: "scoped",
          });
          yield* db.insert(users).values([
            {
              id: ownerId,
              organisationId,
              subject: "owner@example.com",
              displayName: "Owner",
              role: "admin",
            },
            { id: viewerId, organisationId, subject: "viewer@example.com", displayName: "Viewer" },
          ]);
          yield* db.insert(initiatives).values({
            id: initiativeId,
            organisationId,
            ownerId,
            name: "Research",
          });
        }),
      ),
    );
    await Effect.runPromise(
      Layer.buildWithScope(
        server(options(fixture.path, main, port()), signingKey, {
          store: fixtureStorage(fixture.path),
        }),
        scope,
      ),
    );
    const owner = await mintDevToken(signingKey, "owner@example.com", externalId);
    const viewer = await mintDevToken(signingKey, "viewer@example.com", externalId);
    const project = await request(main, "/projects", owner, {
      name: "Research journal",
      key: "RSR",
      description: "A long description. ".repeat(60),
      initiativeId,
    });
    expect(project.status).toBe(201);
    const { id: projectId } = (await project.json()) as { id: string };
    const blocked = await request(main, "/projects", viewer);
    expect(blocked.status).toBe(403);
    expect(await (await request(main, "/me", viewer)).json()).toMatchObject({
      accessStatus: "waitingForInitiative",
    });

    const stream = await fetch(`http://127.0.0.1:${main}/api/v1/updates`, {
      decompress: false,
      headers: { Authorization: `Bearer ${viewer}`, "Accept-Encoding": "gzip" },
      signal: AbortSignal.timeout(2000),
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let received = "";
    const readUntil = async (event: string) => {
      while (!received.includes(`event: ${event}\n`)) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`Stream closed before ${event}.`);
        received += chunk.value;
      }
    };
    try {
      expect(stream.headers.get("content-type")).toContain("text/event-stream");
      expect(stream.headers.get("content-encoding")).toBeNull();
      await readUntil("ready");
      const grant = await fetch(
        `http://127.0.0.1:${main}/api/v1/initiatives/${initiativeId}/members/${viewerId}`,
        {
          method: "PUT",
          headers: { Authorization: `Bearer ${owner}`, "Content-Type": "application/json" },
          body: JSON.stringify({ version: 1, role: "viewer" }),
          signal: AbortSignal.timeout(2000),
        },
      );
      expect(grant.status).toBe(200);
      await readUntil("accessChanged");
      const visible = await request(main, "/projects", viewer);
      expect(visible.status).toBe(200);
      expect(visible.headers.get("content-encoding")).toBe("gzip");
      expect(await visible.json()).toMatchObject({ items: [{ id: projectId }] });
    } finally {
      await reader.cancel().catch(() => {});
    }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.drop();
  }
});

test("SQLite startup refuses a missing file before binding either listener", async () => {
  const fixture = await isolatedSqliteDatabase();
  const main = port();
  const agent = port();
  const missing = join(dirname(fixture.path), "missing.db");
  try {
    const error = await Effect.runPromise(
      Effect.scoped(
        Layer.build(
          server(options(missing, main, agent), null, { store: fixtureStorage(missing) }),
        ),
      ).pipe(Effect.flip),
    );
    expect(error).toMatchObject({ _tag: "SqliteError", reason: "Missing" });
    expect(await Bun.file(missing).exists()).toBe(false);
    for (const bound of [main, agent]) {
      await expect(
        fetch(`http://127.0.0.1:${bound}/health`, { signal: AbortSignal.timeout(2000) }),
      ).rejects.toThrow();
    }
  } finally {
    await fixture.drop();
  }
});

test("SQLite startup refuses a readable file with pending migrations", async () => {
  const fixture = await isolatedSqliteDatabase();
  const main = port();
  const agent = port();
  const empty = join(dirname(fixture.path), "empty.db");
  try {
    await writeFile(empty, "", { flag: "wx", mode: 0o600 });
    const checked = await Effect.runPromise(
      Effect.scoped(
        Layer.build(server(options(empty, main, agent), null, { store: fixtureStorage(empty) })),
      ).pipe(Effect.result),
    );
    expect(Result.isFailure(checked) && checked.failure).toMatchObject({
      _tag: "SqliteError",
      reason: "MigrationsPending",
    });
  } finally {
    await fixture.drop();
  }
});

test("SQLite startup refuses a file migrated by a newer build", async () => {
  const fixture = await isolatedSqliteDatabase();
  const main = port();
  const agent = port();
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(
          openSqlite(fixture.path),
          (db) =>
            db.$client`INSERT INTO __drizzle_migrations (hash, name) VALUES ('example', '20990101000000_future')`,
        ),
      ),
    );
    const started = await Effect.runPromise(
      Effect.scoped(
        Layer.build(
          server(options(fixture.path, main, agent), null, { store: fixtureStorage(fixture.path) }),
        ),
      ).pipe(Effect.result),
    );
    expect(Result.isFailure(started) && started.failure).toMatchObject({
      _tag: "SqliteError",
      reason: "MigrationsUnknown",
    });
  } finally {
    await fixture.drop();
  }
});

test("Entra registration, WorkOS membership and the IRC hook use the SQLite database", async () => {
  const fixture = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const originPort = port();
  const workosOrganisation = "org_example";
  const workosSubject = "user_example";
  const hookToken = "an-example-hook-token-of-at-least-32-bytes";
  try {
    const [entra, workos] = await Promise.all([entraTenant(), workosEnvironment()]);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(fixture.path);
          const [organisation] = yield* db
            .insert(organisations)
            .values({ provider: "workos", externalId: workosOrganisation })
            .returning({ id: organisations.id });
          if (!organisation) throw new Error("The WorkOS test organisation was not created.");
          yield* db.insert(users).values({
            organisationId: organisation.id,
            subject: workosSubject,
            displayName: "Example WorkOS member",
            username: "exampleworkos",
          });
        }),
      ),
    );
    const settings = config({
      ...entra.env,
      DATABASE_BACKEND: "sqlite",
      SQLITE_DATABASE_PATH: fixture.path,
      PORT: String(originPort),
      AUTH_PROVIDERS: "workos,entra",
      WORKOS_CLIENT_ID: "client_example",
      WORKOS_JWKS_URL: workos.jwksUrl,
      IRC_CREDENTIAL_SECRET: "an example credential secret of at least 32 bytes",
      IRC_AUTH_HOOK_TOKEN: hookToken,
      IRC_AUTH_ORGANISATION: `entra:${entra.tenant}`,
      IRC_AUTH_SERVERS: "fleet.example.com:6697,irc.example.com:6697",
      IRC_HQ_SERVER: "irc.example.com",
    });
    await Effect.runPromise(
      Layer.buildWithScope(
        server(settings, null, {
          store: fixtureStorage(fixture.path),
          fetchRemote: (url, options) =>
            url === workos.jwksUrl
              ? Promise.resolve(Response.json({ keys: [workos.jwk] }))
              : entra.fetchRemote(url, options),
        }),
        scope,
      ),
    );
    const call = (path: string, token: string, body?: unknown) =>
      request(originPort, path, token, body);

    const known = await call("/me", await workos.sign(workosSubject, workosOrganisation));
    expect(known.status).toBe(200);
    expect(await known.json()).toMatchObject({ username: "exampleworkos", kind: "human" });
    const unknown = await call("/me", await workos.sign("user_other", workosOrganisation));
    expect(unknown.status).toBe(403);

    const token = await entra.sign(crypto.randomUUID(), { given_name: "Ouzel" });
    const registered = await call("/me", token);
    expect(registered.status).toBe(200);
    const member = (await registered.json()) as { userId: string; username: string };
    expect(member).toMatchObject({ username: "ouzel", isAdmin: false });
    const credential = await call("/me/irc-credential", token, {
      host: "irc.example.com",
      port: 6697,
    });
    expect(credential.status).toBe(200);
    const { password } = (await credential.json()) as { password: string };
    const hook = await call("/irc/authenticate", hookToken, {
      accountName: "OUZEL@laptop",
      passphrase: password,
    });
    expect(hook.status).toBe(200);
    expect(await hook.json()).toEqual({ success: true, accountName: "ouzel" });
    expect((await call("/irc/org-hq/admins", token)).status).toBe(401);
    const administrators = await call("/irc/org-hq/admins", hookToken);
    expect(administrators.status).toBe(200);
    expect(await administrators.json()).toEqual({ accounts: [] });
    expect((await call("/irc/org-hq/roster", token)).status).toBe(401);
    expect(await (await call("/irc/org-hq/roster", hookToken)).json()).toEqual({
      server: { host: "irc.example.com", port: 6697 },
      multipleFleets: false,
      accounts: [],
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(fixture.path);
          const [who] = yield* db
            .select({ organisationId: users.organisationId })
            .from(users)
            .where(eq(users.id, member.userId));
          const organisationId = who!.organisationId;
          const fleetId = crypto.randomUUID();
          yield* db.insert(fleets).values([
            { id: fleetId, organisationId, slug: "aurora", name: "Aurora" },
            { organisationId, slug: "borealis", name: "Borealis" },
          ]);
          const ownerId = crypto.randomUUID();
          const archivedMemberId = crypto.randomUUID();
          const inactiveId = crypto.randomUUID();
          yield* db.insert(users).values([
            {
              id: ownerId,
              organisationId,
              subject: "owner",
              displayName: "Owner",
              username: "owner",
            },
            {
              id: archivedMemberId,
              organisationId,
              subject: "archived-member",
              displayName: "Archived member",
              username: "archived-member",
            },
            {
              id: inactiveId,
              organisationId,
              subject: "inactive",
              displayName: "Inactive",
              username: "inactive",
              active: false,
            },
            {
              organisationId,
              subject: "captain",
              ...agentNameValues({ name: "Captain" }),
              username: "captain",
              agentIrcNick: "captain",
              agentFleet: "aurora",
              agentModel: "example",
              registeredById: ownerId,
              agentRank: "captain",
              agentFleetId: fleetId,
            },
            {
              organisationId,
              subject: "rear",
              ...agentNameValues({ name: "Rear Admiral" }),
              username: "rear",
              agentIrcNick: "rear",
              agentFleet: "aurora",
              agentModel: "example",
              registeredById: ownerId,
              agentRank: "rearAdmiral",
              agentFleetId: fleetId,
            },
          ]);
          const activeId = crypto.randomUUID();
          const archivedId = crypto.randomUUID();
          const childId = crypto.randomUUID();
          yield* db.insert(initiatives).values([
            { id: activeId, organisationId, ownerId, fleetId, name: "Active" },
            { id: archivedId, organisationId, ownerId, fleetId, name: "Archived", archived: true },
          ]);
          yield* db.insert(initiatives).values({
            id: childId,
            organisationId,
            ownerId,
            fleetId,
            name: "Archived branch child",
            parentId: archivedId,
          });
          yield* db.insert(initiativeMemberships).values([
            { organisationId, initiativeId: activeId, userId: member.userId },
            { organisationId, initiativeId: activeId, userId: inactiveId },
            { organisationId, initiativeId: childId, userId: archivedMemberId },
          ]);
        }),
      ),
    );
    expect(await (await call("/irc/org-hq/roster", hookToken)).json()).toEqual({
      server: { host: "irc.example.com", port: 6697 },
      multipleFleets: true,
      accounts: [member.username, "owner", "rear"],
    });
    expect(await (await call("/me/irc-headquarters", token)).json()).toEqual({
      server: { host: "irc.example.com", port: 6697 },
    });
    expect(
      await (
        await call("/me/irc-headquarters", await workos.sign(workosSubject, workosOrganisation))
      ).json(),
    ).toEqual({
      server: null,
    });
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.drop();
  }
});

test("a paired owner enrols an agent whose key can then sign in on SQLite", async () => {
  const fixture = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const main = port();
  const audience = `http://127.0.0.1:${main}`;
  const device = agentKey("p256");
  const agent = agentKey();
  try {
    const { invite, owner } = await Effect.runPromise(
      bootstrapOwner({
        externalOrganisation: "sqlite-pairing",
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
      Layer.buildWithScope(server(settings, null, { store: fixtureStorage(fixture.path) }), scope),
    );
    const pair = await request(main, "/pairing/redeem", undefined, {
      invite: invite.token,
      certificate: device.certificate,
    });
    expect(pair.status).toBe(201);
    expect(pair.headers.get("cache-control")).toBe("no-store");

    const asOwner = async (path: string, body?: unknown) =>
      request(main, path, await deviceToken(device, audience), body);
    const me = await asOwner("/me");
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ userId: owner.id, isAdmin: true });
    const fleet = await asOwner("/fleets", {
      name: "Example Fleet",
      slug: "example",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(fleet.status).toBe(201);
    const issued = await asOwner("/fleets/example/enrolment-tokens", { maxUses: 1 });
    expect(issued.status).toBe(201);
    const { token } = (await issued.json()) as { token: string };
    const payload = {
      name: "Vireo",
      rank: "captain",
      model: "example-model",
      ircNick: "vireo",
      ship: "Example ship",
      certificate: agent.certificate,
      scopes: ["api"],
    };
    const enrolled = await request(main, "/agents/enrol", token, payload);
    expect(enrolled.status).toBe(201);
    expect(enrolled.headers.get("cache-control")).toBe("no-store");
    const registration = (await enrolled.json()) as { agentId: string };
    const repeat = await request(main, "/agents/enrol", token, payload);
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toEqual(registration);
    const jwt = await agentToken(agent, audience);
    const profile = await request(main, "/me", jwt);
    expect(profile.status).toBe(200);
    expect(await profile.json()).toMatchObject({
      userId: registration.agentId,
      kind: "agent",
      agentRank: "captain",
      ship: "Example ship",
      isAdmin: false,
    });
    expect((await request(main, "/me", jwt)).status).toBe(401);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.drop();
  }
});
