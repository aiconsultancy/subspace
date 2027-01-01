import { agentNameValues } from "../src/db/sqlite-agent-name";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { decodeJwt } from "jose";
import { Effect, Result } from "effect";
import { LockTimeoutError, SqlError } from "effect/sql/SqlError";
import {
  type KeyPrincipal,
  type KeyTokenPolicy,
  parseCertificate,
  verifyKeyTokenWith,
} from "../src/agent-keys";
import { externalClockTolerance } from "../src/auth";
import type { Provider } from "../src/config";
import { Database, databaseLayer } from "../src/db";
import { problemTypes } from "../src/problems";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import type { KeyTokenStore } from "../src/stores/key-token/store";
import { keyTokenStorePostgres } from "../src/stores/key-token/postgres";
import { keyTokenStoreSqlite } from "../src/stores/key-token/sqlite";
import { type AgentKey, agentKey, agentToken, deviceToken } from "./certificates";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// Each PostgreSQL test creates and migrates a database, which a busy machine does slowly.
setDefaultTimeout(60_000);

const audience = "https://api.example.com";
const policy: KeyTokenPolicy = {
  agentAudience: audience,
  deviceAudience: audience,
  providers: new Set<Provider>(["dev"]),
};
const minute = 60_000;

interface Fixture {
  readonly organisation: string;
  readonly member: string;
  readonly credential: string;
  readonly key: AgentKey;
  /** A person, not an agent, with one device credential. */
  readonly deviceMember: string;
  readonly deviceCredential: string;
  readonly deviceKey: AgentKey;
}

interface Prepared extends Fixture {
  readonly name: string;
  readonly registrar: string;
  readonly fingerprint: string;
  readonly publicKey: string;
  readonly deviceFingerprint: string;
  readonly devicePublicKey: string;
}

type Verdict =
  | { readonly ok: true; readonly principal: KeyPrincipal }
  | { readonly ok: false; readonly status: number; readonly type: string };

interface Backend {
  seed(): Promise<Fixture>;
  verify(token: string, wrap?: (store: KeyTokenStore) => KeyTokenStore): Promise<Verdict>;
  touch(credentialId: string): Promise<void>;
  prune(): Promise<void>;
  credential(
    credentialId: string,
  ): Promise<{ readonly lastUsedAt: number | null; readonly revoked: boolean }>;
  setLastUsed(credentialId: string, at: number | null): Promise<unknown>;
  revoke(credentialId: string): Promise<unknown>;
  deactivate(memberId: string): Promise<unknown>;
  record(credentialId: string, jti: string, expiresAt: number): Promise<unknown>;
  records(credentialId: string): Promise<number[]>;
  close(): Promise<void>;
}

const id = () => crypto.randomUUID();

async function prepare(): Promise<Prepared> {
  const key = agentKey("ed25519");
  const parsed = await parseCertificate(key.certificate);
  if (!parsed.ok) throw new Error("a fictional certificate must parse");
  const deviceKey = agentKey("p256");
  const device = await parseCertificate(deviceKey.certificate);
  if (!device.ok) throw new Error("a fictional device certificate must parse");
  const name = `Keyed-${id().slice(0, 8)}`;
  return {
    organisation: id(),
    member: id(),
    credential: id(),
    registrar: id(),
    name,
    key,
    fingerprint: parsed.certificate.fingerprint,
    publicKey: parsed.certificate.publicKey,
    deviceMember: id(),
    deviceCredential: id(),
    deviceKey,
    deviceFingerprint: device.certificate.fingerprint,
    devicePublicKey: device.certificate.publicKey,
  };
}

/** A failing claim: the replay store's database failure, as the policy sees it. */
const claimFailure = () =>
  Effect.fail(
    new EffectDrizzleQueryError({
      query: "insert",
      params: undefined,
      cause: new Error("disk full"),
    }),
  );

const failureType = (error: unknown): string =>
  typeof error === "object" && error !== null && "type" in error && typeof error.type === "string"
    ? error.type
    : "about:blank";

function verdict(
  check: Effect.Effect<KeyPrincipal, { readonly status: number }>,
): Effect.Effect<Verdict, never> {
  return Effect.map(Effect.result(check), (result) =>
    Result.isSuccess(result)
      ? { ok: true as const, principal: result.success }
      : {
          ok: false as const,
          status: result.failure.status,
          type: failureType(result.failure),
        },
  );
}

async function sqliteBackend(): Promise<Backend> {
  const { path, drop } = await isolatedSqliteDatabase();
  const use = <A>(run: (db: SqliteDatabase) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), run)));
  return {
    seed: async () => {
      const prepared = await prepare();
      await use((db) =>
        Effect.gen(function* () {
          yield* db.insert(sqlite.organisations).values({
            id: prepared.organisation,
            provider: "dev",
            externalId: prepared.organisation,
          });
          yield* db.insert(sqlite.users).values([
            {
              id: prepared.registrar,
              organisationId: prepared.organisation,
              subject: `${prepared.registrar}@example.com`,
              displayName: `Registrar ${prepared.registrar.slice(0, 8)}`,
            },
            {
              id: prepared.member,
              organisationId: prepared.organisation,
              subject: `${prepared.member}@example.com`,
              ...agentNameValues({ name: prepared.name }),
              agentRank: "captain",
              agentFleet: "keys",
              agentModel: "example-model",
              registeredById: prepared.registrar,
              agentIrcNick: prepared.name,
              username: prepared.name,
            },
            {
              id: prepared.deviceMember,
              organisationId: prepared.organisation,
              subject: `${prepared.deviceMember}@example.com`,
              displayName: "Fictional Device Owner",
              username: `device-${prepared.deviceMember.slice(0, 8)}`,
            },
          ]);
          yield* db.insert(sqlite.agentCredentials).values([
            {
              id: prepared.credential,
              organisationId: prepared.organisation,
              userId: prepared.member,
              fingerprint: prepared.fingerprint,
              algorithm: "EdDSA",
              certificate: prepared.key.certificate,
              publicKey: prepared.publicKey,
              scopes: ["api"],
            },
            {
              id: prepared.deviceCredential,
              organisationId: prepared.organisation,
              userId: prepared.deviceMember,
              fingerprint: prepared.deviceFingerprint,
              algorithm: "ES256",
              certificate: prepared.deviceKey.certificate,
              publicKey: prepared.devicePublicKey,
              scopes: ["api", "irc"],
            },
          ]);
        }),
      );
      return prepared;
    },
    verify: (token, wrap) =>
      use((db) => {
        const store = keyTokenStoreSqlite(db);
        return verdict(verifyKeyTokenWith(wrap ? wrap(store) : store, token, policy));
      }),
    touch: (credentialId) => use((db) => keyTokenStoreSqlite(db).touch(credentialId)),
    prune: () => use((db) => keyTokenStoreSqlite(db).prune()),
    credential: (credentialId) =>
      use((db) =>
        Effect.gen(function* () {
          const [row] = yield* db
            .select({
              lastUsedAt: sqlite.agentCredentials.lastUsedAt,
              revokedAt: sqlite.agentCredentials.revokedAt,
            })
            .from(sqlite.agentCredentials)
            .where(eq(sqlite.agentCredentials.id, credentialId));
          return {
            lastUsedAt: row?.lastUsedAt?.getTime() ?? null,
            revoked: row?.revokedAt != null,
          };
        }),
      ),
    setLastUsed: (credentialId, at) =>
      use((db) =>
        db
          .update(sqlite.agentCredentials)
          .set({ lastUsedAt: at === null ? null : new Date(at) })
          .where(eq(sqlite.agentCredentials.id, credentialId)),
      ),
    revoke: (credentialId) =>
      use((db) =>
        db
          .update(sqlite.agentCredentials)
          .set({ revokedAt: new Date() })
          .where(eq(sqlite.agentCredentials.id, credentialId)),
      ),
    deactivate: (memberId) =>
      use((db) =>
        db.update(sqlite.users).set({ active: false }).where(eq(sqlite.users.id, memberId)),
      ),
    record: (credentialId, jti, expiresAt) =>
      use((db) =>
        db
          .insert(sqlite.agentTokenIds)
          .values({ credentialId, jti, expiresAt: new Date(expiresAt) }),
      ),
    records: (credentialId) =>
      use((db) =>
        Effect.map(
          db
            .select({ expiresAt: sqlite.agentTokenIds.expiresAt })
            .from(sqlite.agentTokenIds)
            .where(eq(sqlite.agentTokenIds.credentialId, credentialId))
            .orderBy(sqlite.agentTokenIds.expiresAt),
          (rows) => rows.map((row) => row.expiresAt.getTime()),
        ),
      ),
    close: drop,
  };
}

async function postgresBackend(
  database?: Awaited<ReturnType<typeof isolatedDatabase>>,
): Promise<Backend> {
  database ??= await isolatedDatabase("key_token");
  const { url, drop } = database;
  const layer = databaseLayer(url, 4);
  const use = <A>(run: (db: Database["Service"]) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.flatMap(Database, run).pipe(Effect.provide(layer)));
  return {
    seed: async () => {
      const prepared = await prepare();
      await use((db) =>
        Effect.gen(function* () {
          yield* db.insert(postgres.organisations).values({
            id: prepared.organisation,
            provider: "dev",
            externalId: prepared.organisation,
          });
          yield* db.insert(postgres.users).values([
            {
              id: prepared.registrar,
              organisationId: prepared.organisation,
              subject: `${prepared.registrar}@example.com`,
              displayName: `Registrar ${prepared.registrar.slice(0, 8)}`,
            },
            {
              id: prepared.member,
              organisationId: prepared.organisation,
              subject: `${prepared.member}@example.com`,
              ...agentNameValues({ name: prepared.name }),
              agentRank: "captain",
              agentFleet: "keys",
              agentModel: "example-model",
              registeredById: prepared.registrar,
              agentIrcNick: prepared.name,
              username: prepared.name,
            },
            {
              id: prepared.deviceMember,
              organisationId: prepared.organisation,
              subject: `${prepared.deviceMember}@example.com`,
              displayName: "Fictional Device Owner",
              username: `device-${prepared.deviceMember.slice(0, 8)}`,
            },
          ]);
          yield* db.insert(postgres.agentCredentials).values([
            {
              id: prepared.credential,
              organisationId: prepared.organisation,
              userId: prepared.member,
              fingerprint: prepared.fingerprint,
              algorithm: "EdDSA",
              certificate: prepared.key.certificate,
              publicKey: prepared.publicKey,
              scopes: ["api"],
            },
            {
              id: prepared.deviceCredential,
              organisationId: prepared.organisation,
              userId: prepared.deviceMember,
              fingerprint: prepared.deviceFingerprint,
              algorithm: "ES256",
              certificate: prepared.deviceKey.certificate,
              publicKey: prepared.devicePublicKey,
              scopes: ["api", "irc"],
            },
          ]);
        }),
      );
      return prepared;
    },
    verify: (token, wrap) =>
      use((db) => {
        const store = keyTokenStorePostgres(db);
        return verdict(verifyKeyTokenWith(wrap ? wrap(store) : store, token, policy));
      }),
    touch: (credentialId) => use((db) => keyTokenStorePostgres(db).touch(credentialId)),
    prune: () => use((db) => keyTokenStorePostgres(db).prune()),
    credential: (credentialId) =>
      use((db) =>
        Effect.gen(function* () {
          const [row] = yield* db
            .select({
              lastUsedAt: postgres.agentCredentials.lastUsedAt,
              revokedAt: postgres.agentCredentials.revokedAt,
            })
            .from(postgres.agentCredentials)
            .where(eq(postgres.agentCredentials.id, credentialId));
          return {
            lastUsedAt: row?.lastUsedAt?.getTime() ?? null,
            revoked: row?.revokedAt != null,
          };
        }),
      ),
    setLastUsed: (credentialId, at) =>
      use((db) =>
        db
          .update(postgres.agentCredentials)
          .set({ lastUsedAt: at === null ? null : new Date(at) })
          .where(eq(postgres.agentCredentials.id, credentialId)),
      ),
    revoke: (credentialId) =>
      use((db) =>
        db
          .update(postgres.agentCredentials)
          .set({ revokedAt: new Date() })
          .where(eq(postgres.agentCredentials.id, credentialId)),
      ),
    deactivate: (memberId) =>
      use((db) =>
        db.update(postgres.users).set({ active: false }).where(eq(postgres.users.id, memberId)),
      ),
    record: (credentialId, jti, expiresAt) =>
      use((db) =>
        db
          .insert(postgres.agentTokenIds)
          .values({ credentialId, jti, expiresAt: new Date(expiresAt) }),
      ),
    records: (credentialId) =>
      use((db) =>
        Effect.map(
          db
            .select({ expiresAt: postgres.agentTokenIds.expiresAt })
            .from(postgres.agentTokenIds)
            .where(eq(postgres.agentTokenIds.credentialId, credentialId))
            .orderBy(postgres.agentTokenIds.expiresAt),
          (rows) => rows.map((row) => row.expiresAt.getTime()),
        ),
      ),
    close: drop,
  };
}

function keyTokenTests(open: () => Promise<Backend>) {
  let backend: Backend;
  let fixture: Fixture;
  beforeAll(async () => {
    backend = await open();
  });
  beforeEach(async () => {
    fixture = await backend.seed();
  });
  afterAll(async () => {
    await backend.close();
  });

  test("a valid agent token is accepted once: its member and credential are read, its jti is recorded until the token and clock tolerance end, and its credential is touched", async () => {
    const before = Date.now();
    const token = await agentToken(fixture.key, audience);
    const { exp } = decodeJwt(token);
    const verdict = await backend.verify(token, (store) => ({
      ...store,
      findCredentials: (fingerprint) =>
        Effect.tap(store.findCredentials(fingerprint), (rows) =>
          Effect.sync(() => {
            expect(rows).toHaveLength(1);
            expect(Object.keys(rows[0]!.credential).sort()).toEqual([
              "algorithm",
              "id",
              "publicKey",
              "scopes",
            ]);
          }),
        ),
    }));
    expect(verdict).toMatchObject({
      ok: true,
      principal: {
        member: { id: fixture.member },
        credential: { id: fixture.credential },
        expiresAt: exp,
      },
    });
    expect(await backend.records(fixture.credential)).toEqual([
      (exp! + externalClockTolerance) * 1000,
    ]);
    const { lastUsedAt } = await backend.credential(fixture.credential);
    expect(lastUsedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(lastUsedAt).toBeLessThanOrEqual(Date.now() + 1000);
  });

  test("a replayed token is refused as unauthorised, and its first use is the only record", async () => {
    const token = await agentToken(fixture.key, audience);
    expect((await backend.verify(token)).ok).toBe(true);
    const { lastUsedAt } = await backend.credential(fixture.credential);
    expect(await backend.verify(token)).toEqual({
      ok: false,
      status: 401,
      type: "about:blank",
    });
    expect(await backend.records(fixture.credential)).toHaveLength(1);
    expect((await backend.credential(fixture.credential)).lastUsedAt).toBe(lastUsedAt);
  });

  test("a revoked credential is refused before anything is recorded", async () => {
    await backend.revoke(fixture.credential);
    expect(await backend.verify(await agentToken(fixture.key, audience))).toEqual({
      ok: false,
      status: 401,
      type: "about:blank",
    });
    expect(await backend.records(fixture.credential)).toEqual([]);
    expect((await backend.credential(fixture.credential)).lastUsedAt).toBeNull();
  });

  test("a device token that verifies under a revoked key names revocation; expired and forged ones do not", async () => {
    const device = () => deviceToken(fixture.deviceKey, audience);
    const accepted = await device();
    expect((await backend.verify(accepted)).ok).toBe(true);
    await backend.revoke(fixture.deviceCredential);
    // The exact token accepted before revocation is a replay, not a fresh revocation signal.
    expect(await backend.verify(accepted)).toEqual({
      ok: false,
      status: 401,
      type: "about:blank",
    });
    expect(await backend.verify(await device())).toEqual({
      ok: false,
      status: 401,
      type: problemTypes.deviceRevoked,
    });
    // An expired token still verifies under the revoked key, but is not a live device.
    expect(
      await backend.verify(
        await deviceToken(fixture.deviceKey, audience, {
          issuedAt: Math.floor(Date.now() / 1000) - 400,
        }),
      ),
    ).toEqual({ ok: false, status: 401, type: "about:blank" });
    // A token that only names the revoked key, signed by another key, proves nothing.
    expect(
      await backend.verify(
        await deviceToken(agentKey("ed25519"), audience, {
          header: { kid: fixture.deviceKey.fingerprint },
          claims: { sub: fixture.deviceKey.fingerprint },
        }),
      ),
    ).toEqual({ ok: false, status: 401, type: "about:blank" });
  });

  test("a revoked agent key signing a device token stays the generic 401", async () => {
    await backend.revoke(fixture.credential);
    expect(await backend.verify(await deviceToken(fixture.key, audience))).toEqual({
      ok: false,
      status: 401,
      type: "about:blank",
    });
  });

  test("an inactive member is forbidden before anything is recorded", async () => {
    await backend.deactivate(fixture.member);
    expect(await backend.verify(await agentToken(fixture.key, audience))).toEqual({
      ok: false,
      status: 403,
      type: "about:blank",
    });
    expect(await backend.records(fixture.credential)).toEqual([]);
    expect((await backend.credential(fixture.credential)).lastUsedAt).toBeNull();
  });

  test("a token outside its times is refused before its jti is recorded", async () => {
    const expired = await agentToken(fixture.key, audience, {
      issuedAt: Math.floor(Date.now() / 1000) - 400,
    });
    expect(await backend.verify(expired)).toEqual({
      ok: false,
      status: 401,
      type: "about:blank",
    });
    expect(await backend.records(fixture.credential)).toEqual([]);
  });

  test("a failing record is a server error, and the credential is not touched", async () => {
    const verdict = await backend.verify(await agentToken(fixture.key, audience), (store) => ({
      ...store,
      claim: claimFailure,
    }));
    expect(verdict).toEqual({ ok: false, status: 500, type: "about:blank" });
    expect((await backend.credential(fixture.credential)).lastUsedAt).toBeNull();
  });

  test("lookup and claim timeouts are retryable, and a failed stamp cannot undo a claim", async () => {
    const timeout = new SqlError({ reason: new LockTimeoutError({ cause: new Error("locked") }) });
    for (const operation of ["findCredentials", "claim"] as const) {
      const before = await backend.records(fixture.credential);
      const token = await agentToken(fixture.key, audience);
      const result = await backend.verify(token, (store) => ({
        ...store,
        [operation]: () => Effect.fail(timeout),
      }));
      expect(result, operation).toEqual({ ok: false, status: 503, type: "about:blank" });
      expect(await backend.records(fixture.credential)).toEqual(before);
      expect(await backend.verify(token)).toMatchObject({ ok: true });
    }

    const token = await agentToken(fixture.key, audience);
    const result = await backend.verify(token, (store) => ({
      ...store,
      touch: () => Effect.fail(timeout),
    }));
    expect(result).toMatchObject({ ok: true });
    expect(await backend.verify(token)).toEqual({ ok: false, status: 401, type: "about:blank" });
  });

  test("a credential is touched at most once a minute", async () => {
    const now = Date.now();
    await backend.touch(fixture.credential);
    expect((await backend.credential(fixture.credential)).lastUsedAt).toBeGreaterThanOrEqual(
      now - 1000,
    );
    await backend.setLastUsed(fixture.credential, now - 30_000);
    await backend.touch(fixture.credential);
    expect((await backend.credential(fixture.credential)).lastUsedAt).toBe(now - 30_000);
    await backend.setLastUsed(fixture.credential, now - minute - 1000);
    await backend.touch(fixture.credential);
    expect((await backend.credential(fixture.credential)).lastUsedAt).toBeGreaterThan(now - 30_000);
  });

  test("a request sends the last used update only when its lookup found it due by the database clock", async () => {
    let touches = 0;
    /** Signs in while this process's clock is wrong by `drift` at each decision about the stamp. */
    const signIn = async (drift: number) => {
      const token = await agentToken(fixture.key, audience);
      const wrong = Effect.sync(() => void setSystemTime(new Date(Date.now() + drift)));
      const right = Effect.sync(() => void setSystemTime());
      const verdict = await backend
        .verify(token, (store) => ({
          ...store,
          findCredentials: (fingerprint) =>
            // Suspended, so that a time bound while the query is built is the wrong one too.
            Effect.ensuring(
              Effect.andThen(
                wrong,
                Effect.suspend(() => store.findCredentials(fingerprint)),
              ),
              right,
            ),
          claim: (claim) => Effect.tap(store.claim(claim), () => wrong),
          touch: (id) => {
            touches++;
            return store.touch(id);
          },
        }))
        .finally(() => setSystemTime());
      expect(verdict.ok).toBe(true);
    };
    await signIn(0);
    expect(touches).toBe(1);
    await signIn(60 * minute);
    expect(touches).toBe(1);
    const stale = Date.now() - minute - 1000;
    await backend.setLastUsed(fixture.credential, stale);
    await signIn(-60 * minute);
    expect(touches).toBe(2);
    expect((await backend.credential(fixture.credential)).lastUsedAt).toBeGreaterThan(stale);
  });

  test("pruning removes records expired more than five minutes ago by the database clock, and keeps the rest", async () => {
    const now = Date.now();
    await backend.record(fixture.credential, "long-gone", now - 10 * minute);
    await backend.record(fixture.credential, "just-stale", now - 5 * minute - 2000);
    await backend.record(fixture.credential, "just-fresh", now - 5 * minute + 2000);
    await backend.record(fixture.credential, "live", now + 60 * minute);
    await backend.prune();
    expect(await backend.records(fixture.credential)).toEqual([
      now - 5 * minute + 2000,
      now + 60 * minute,
    ]);
  });
}

describe("key token verification on a migrated SQLite file", () => {
  keyTokenTests(sqliteBackend);
});

describe.skipIf(!testDatabase)("key token verification on a fresh PostgreSQL database", () => {
  keyTokenTests(() => postgresBackend());
});

test.skipIf(!testDatabase)("sign-in finishes while the credential is still locked", async () => {
  const database = await isolatedDatabase("key_touch_lock");
  try {
    const backend = await postgresBackend(database);
    const fixture = await backend.seed();
    const token = await agentToken(fixture.key, audience);
    await database.client.query("begin");
    await database.client.query(
      "select id from agent_credentials where id = $1 for no key update",
      [fixture.credential],
    );
    const layer = databaseLayer(database.url, 1, undefined, { statement_timeout: "5s" });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* Database;
        return yield* verdict(verifyKeyTokenWith(keyTokenStorePostgres(db), token, policy));
      }).pipe(Effect.provide(layer), Effect.timeout("2 seconds")),
    );
    expect(result).toMatchObject({
      ok: true,
      principal: { credential: { id: fixture.credential } },
    });
    expect((await backend.credential(fixture.credential)).lastUsedAt).toBeNull();
    await database.client.query("rollback");
    expect(await backend.verify(token)).toEqual({ ok: false, status: 401, type: "about:blank" });
  } finally {
    await database.drop();
  }
});
