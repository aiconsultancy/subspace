import { agentNameValues } from "../src/db/sqlite-agent-name";
import { Database as SqliteFile } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Redacted } from "effect";
import { LockTimeoutError, SqlError } from "effect/sql/SqlError";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { decideIrcSignInWith, mintIrcCredential } from "../src/irc";
import * as postgres from "../src/schema";
import type { IrcSignInStore } from "../src/stores/irc-sign-in/contract";
import { ircSignInStorePostgres } from "../src/stores/irc-sign-in/postgres";
import { ircSignInStoreSqlite } from "../src/stores/irc-sign-in/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const host = "irc.example.com";
const localName = "Local";
const humanFp = "a1".repeat(32);
const agentFp = "b2".repeat(32);
const otherFp = "c3".repeat(32);
const apiOnlyFp = "d4".repeat(32);

function fixture() {
  const org = crypto.randomUUID();
  const otherOrg = crypto.randomUUID();
  const human = crypto.randomUUID();
  const agent = crypto.randomUUID();
  const other = crypto.randomUUID();
  const credentials = [
    { userId: human, organisationId: org, fingerprint: humanFp, scopes: ["api", "irc"] as const },
    { userId: agent, organisationId: org, fingerprint: agentFp, scopes: ["irc"] as const },
    { userId: other, organisationId: otherOrg, fingerprint: otherFp, scopes: ["irc"] as const },
    { userId: agent, organisationId: org, fingerprint: apiOnlyFp, scopes: ["api"] as const },
  ].map((row) => ({
    ...row,
    id: crypto.randomUUID(),
    algorithm: "EdDSA" as const,
    certificate: "Fictional certificate metadata",
    publicKey: "Fictional public key metadata",
    scopes: [...row.scopes],
  }));
  return {
    organisations: [
      { id: org, externalId: localName, provider: "dev" as const },
      { id: otherOrg, externalId: "Other", provider: "dev" as const },
    ],
    people: [
      {
        id: human,
        organisationId: org,
        subject: "human",
        displayName: "Ada",
        username: "ada",
        role: "admin" as const,
      },
      {
        id: crypto.randomUUID(),
        organisationId: org,
        subject: "inactive",
        displayName: "Former admin",
        username: "former",
        role: "admin" as const,
        active: false,
      },
      {
        id: other,
        organisationId: otherOrg,
        subject: "other",
        displayName: "Other",
        username: "other",
        role: "admin" as const,
      },
    ],
    fleets: [
      { organisationId: org, slug: "example", name: "Example" },
      { organisationId: org, slug: "other", name: "Other" },
    ],
    rearAdmiral: {
      organisationId: org,
      subject: "rear-admiral",
      ...agentNameValues({ name: "Rear Admiral" }),
      agentRank: "rearAdmiral" as const,
      agentFleet: "other",
      agentModel: "example-model",
      agentIrcNick: "rear-admiral",
      username: "rear-admiral",
      registeredById: human,
    },
    agent: {
      id: agent,
      organisationId: org,
      subject: "agent",
      ...agentNameValues({ name: "Agent" }),
      agentRank: "captain" as const,
      agentFleet: "example",
      agentModel: "example-model",
      agentIrcNick: "agent",
      username: "agent",
      registeredById: human,
    },
    credentials,
    device: credentials[0]!.id,
    agentKey: credentials[1]!.id,
    human,
    agentId: agent,
    other,
  };
}

type CredentialWrites = {
  lastUsed: (id: string) => Effect.Effect<Date | null | undefined, unknown>;
  revoke: (id: string) => Effect.Effect<unknown, unknown>;
};

const hook = { provider: "dev" as const, externalOrganisation: localName };

function signIns(store: IrcSignInStore) {
  const secret = Redacted.make(crypto.randomUUID());
  return {
    decide: (body: object, signInStore = store) =>
      decideIrcSignInWith(signInStore, hook, secret, [host], JSON.stringify(body)),
    password: (id: string, key?: string) =>
      mintIrcCredential(secret, id, host, Date.now(), key).password,
  };
}

function verify(store: IrcSignInStore, data: ReturnType<typeof fixture>, writes: CredentialWrites) {
  const { decide, password } = signIns(store);
  return Effect.gen(function* () {
    const failingTouch = {
      ...store,
      touch: () =>
        Effect.fail(new SqlError({ reason: new LockTimeoutError({ cause: new Error("locked") }) })),
    };
    expect(yield* decide({ certfp: agentFp }, failingTouch)).toMatchObject({
      ok: true,
      accountName: "agent",
    });
    const passphrase = password(data.human, data.device);
    expect(yield* decide({ accountName: "ada", passphrase }, failingTouch)).toMatchObject({
      ok: true,
      accountName: "ada",
    });
    expect(yield* store.administrators(hook)).toEqual([{ username: "ada" }]);
    expect(yield* store.headquarters(hook)).toEqual({
      organisationId: data.organisations[0]!.id,
      multipleFleets: true,
      accounts: ["ada", "rear-admiral"],
    });
    expect(yield* decide({ certfp: agentFp.toUpperCase() })).toEqual({
      ok: true,
      accountName: "agent",
      userId: data.agentId,
    });
    expect(yield* writes.lastUsed(data.agentKey)).toBeInstanceOf(Date);
    expect(yield* decide({ certfp: apiOnlyFp })).toMatchObject({ ok: false, reason: "scope" });
    expect(yield* decide({ certfp: humanFp })).toMatchObject({ ok: false, reason: "not an agent" });
    expect(yield* decide({ certfp: otherFp })).toMatchObject({
      ok: false,
      reason: "unknown certificate",
    });
    expect(yield* writes.lastUsed(data.device)).toBeNull();
    const other = yield* decide({ accountName: "other", passphrase: password(data.other) });
    expect(other).toMatchObject({ ok: false, reason: "organisation" });
    yield* writes.revoke(data.agentKey);
    expect(yield* decide({ certfp: agentFp })).toMatchObject({
      ok: false,
      reason: "unknown certificate",
    });

    expect(yield* decide({ accountName: "ADA@EXAMPLE.COM", passphrase })).toEqual({
      ok: true,
      accountName: "ada",
      userId: data.human,
    });
    expect(yield* writes.lastUsed(data.device)).toBeInstanceOf(Date);
    yield* writes.revoke(data.device);
    expect(yield* decide({ accountName: "ada", passphrase })).toMatchObject({
      ok: false,
      reason: "revoked credential",
    });
    expect(yield* decide({ accountName: "ada", passphrase: password(data.human) })).toMatchObject({
      ok: true,
      accountName: "ada",
    });
  });
}

const seedSqlite = (db: SqliteDatabase) =>
  Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    yield* db.insert(sqlite.users).values(data.people);
    yield* db.insert(sqlite.fleets).values(data.fleets);
    yield* db
      .insert(sqlite.users)
      .values([data.agent, { id: crypto.randomUUID(), ...data.rearAdmiral }]);
    yield* db.insert(sqlite.agentCredentials).values(data.credentials);
    return data;
  });

test("SQLite IRC sign-in with a key used this minute does not wait for the write lock", () =>
  withSqlite((db, path) =>
    Effect.gen(function* () {
      const data = yield* seedSqlite(db);
      const { decide, password } = signIns(ircSignInStoreSqlite(db));
      const bodies = [
        { certfp: agentFp },
        { accountName: "ada", passphrase: password(data.human, data.device) },
      ];
      for (const body of bodies) expect(yield* decide(body)).toMatchObject({ ok: true });
      using writer = new SqliteFile(path);
      writer.run("begin immediate");
      for (const body of bodies) expect(yield* decide(body)).toMatchObject({ ok: true });
    }),
  ));

test("SQLite IRC sign-in checks scoped identities and updates last use", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const data = yield* seedSqlite(db);
      yield* verify(ircSignInStoreSqlite(db), data, {
        lastUsed: (id) =>
          db
            .select({ lastUsedAt: sqlite.agentCredentials.lastUsedAt })
            .from(sqlite.agentCredentials)
            .where(eq(sqlite.agentCredentials.id, id))
            .pipe(Effect.map(([row]) => row?.lastUsedAt)),
        revoke: (id) =>
          db
            .update(sqlite.agentCredentials)
            .set({ revokedAt: new Date() })
            .where(eq(sqlite.agentCredentials.id, id)),
      });
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL IRC hook store", () => {
  test("keeps the same sign-in checks and last-use writes", async () => {
    const database = await isolatedDatabase("irc_sign_in");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const data = fixture();
          yield* db.insert(postgres.organisations).values(data.organisations);
          yield* db.insert(postgres.users).values(data.people);
          yield* db.insert(postgres.fleets).values(data.fleets);
          yield* db
            .insert(postgres.users)
            .values([data.agent, { id: crypto.randomUUID(), ...data.rearAdmiral }]);
          yield* db.insert(postgres.agentCredentials).values(data.credentials);
          yield* verify(ircSignInStorePostgres(db), data, {
            lastUsed: (id) =>
              db
                .select({ lastUsedAt: postgres.agentCredentials.lastUsedAt })
                .from(postgres.agentCredentials)
                .where(eq(postgres.agentCredentials.id, id))
                .pipe(Effect.map(([row]) => row?.lastUsedAt)),
            revoke: (id) =>
              db
                .update(postgres.agentCredentials)
                .set({ revokedAt: new Date() })
                .where(eq(postgres.agentCredentials.id, id)),
          });
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
