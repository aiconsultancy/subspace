import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { signedInAs, type Member } from "../src/identity";
import { lockOrganisation } from "../src/organisation-lock";
import {
  confirmCaller,
  confirmCallerWith,
  managedPerson,
  managedPersonWith,
  type Caller,
} from "../src/people";
import * as postgres from "../src/schema";
import { peopleLookupSqlite, callerRecheckSqlite } from "../src/stores/people/sqlite";
import { agentKey } from "./certificates";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

function input() {
  const id = () => crypto.randomUUID();
  const organisationId = id();
  const foreign = id();
  const admin = id();
  const person = "af0c0000-0000-4000-8000-000000000001";
  const captain = id();
  const outsider = id();
  const device = id();
  const key = agentKey();
  return {
    admin,
    person,
    captain,
    outsider,
    device,
    organisations: [
      { id: organisationId, provider: "entra" as const, externalId: organisationId },
      { id: foreign, provider: "entra" as const, externalId: foreign },
    ],
    members: [
      {
        id: admin,
        organisationId,
        subject: "example-admin",
        displayName: "Example Admin",
        role: "admin" as const,
        tokenRole: "admin" as const,
      },
      { id: person, organisationId, subject: "example-person", displayName: "Example Person" },
      {
        id: captain,
        organisationId,
        subject: "example-captain",
        ...agentNameValues({ name: "Example Captain" }),
        agentRank: "captain" as const,
        agentFleet: "example",
        agentModel: "example-model",
        agentIrcNick: "ExampleCaptain",
        username: "ExampleCaptain",
        registeredById: admin,
      },
      {
        id: outsider,
        organisationId: foreign,
        subject: "example-outsider",
        displayName: "Other Person",
      },
    ],
    credential: {
      id: device,
      organisationId,
      userId: admin,
      fingerprint: key.fingerprint,
      algorithm: "EdDSA" as const,
      certificate: key.certificate,
      publicKey: key.publicKey.export({ type: "spki" as const, format: "pem" as const }).toString(),
      scopes: ["api" as const],
    },
  };
}

type Fixture = {
  readonly data: ReturnType<typeof input>;
  readonly member: (id: string) => Member;
};

type Backend = Fixture & {
  readonly manage: (caller: Caller, id: string | null) => Effect.Effect<string, unknown>;
  readonly confirm: (
    caller: Caller,
  ) => Effect.Effect<Caller & { provisionedRole: Member["role"] }, unknown>;
  readonly withdrawTokenRole: () => Effect.Effect<unknown, unknown>;
  readonly revokeDevice: () => Effect.Effect<unknown, unknown>;
  readonly deactivateAdmin: () => Effect.Effect<unknown, unknown>;
};

const request = (member: Member): Caller => ({
  ...signedInAs(member, "provisioned"),
  tokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
});

function sqliteBackend(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const data = input();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    const members = yield* db.insert(sqlite.users).values(data.members).returning();
    yield* db.insert(sqlite.agentCredentials).values(data.credential);
    const people = peopleLookupSqlite(db);
    return {
      data,
      member: (id) => members.find((member) => member.id === id)!,
      manage: (caller, id) => managedPersonWith(people, caller, id),
      confirm: (caller) =>
        db.transaction((tx) => confirmCallerWith(callerRecheckSqlite(tx), caller)),
      withdrawTokenRole: () =>
        db.update(sqlite.users).set({ tokenRole: "member" }).where(eq(sqlite.users.id, data.admin)),
      revokeDevice: () =>
        db
          .update(sqlite.agentCredentials)
          .set({ revokedAt: new Date() })
          .where(eq(sqlite.agentCredentials.id, data.device)),
      deactivateAdmin: () =>
        db.update(sqlite.users).set({ active: false }).where(eq(sqlite.users.id, data.admin)),
    } satisfies Backend;
  });
}

function postgresBackend(db: PgDb) {
  return Effect.gen(function* () {
    const data = input();
    yield* db.insert(postgres.organisations).values(data.organisations);
    const members = yield* db.insert(postgres.users).values(data.members).returning();
    yield* db.insert(postgres.agentCredentials).values(data.credential);
    return {
      data,
      member: (id) => members.find((member) => member.id === id)!,
      manage: (caller, id) => managedPerson(db, caller, id),
      confirm: (caller) =>
        db.transaction((tx) =>
          Effect.andThen(lockOrganisation(tx, caller.organisationId), confirmCaller(tx, caller)),
        ),
      withdrawTokenRole: () =>
        db
          .update(postgres.users)
          .set({ tokenRole: "member" })
          .where(eq(postgres.users.id, data.admin)),
      revokeDevice: () =>
        db
          .update(postgres.agentCredentials)
          .set({ revokedAt: new Date() })
          .where(eq(postgres.agentCredentials.id, data.device)),
      deactivateAdmin: () =>
        db.update(postgres.users).set({ active: false }).where(eq(postgres.users.id, data.admin)),
    } satisfies Backend;
  });
}

async function withPostgres<A, E>(use: (db: PgDb) => Effect.Effect<A, E, Scope.Scope>) {
  const fixture = await isolatedDatabase("people");
  try {
    return await Effect.runPromise(
      Effect.scoped(Effect.flatMap(Database, use).pipe(Effect.provide(databaseLayer(fixture.url)))),
    );
  } finally {
    await fixture.drop();
  }
}

function cases(run: (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>) {
  test("resolves the caller or an administrator's local human target", () =>
    run(({ data, member, manage }) =>
      Effect.gen(function* () {
        const admin = request(member(data.admin));
        const person = request(member(data.person));
        const captain = request(member(data.captain));
        expect(yield* manage(person, null)).toBe(data.person);
        expect(yield* manage(admin, data.person.toUpperCase())).toBe(data.person);
        expect(yield* Effect.flip(manage(person, data.admin))).toMatchObject({ status: 403 });
        expect(yield* Effect.flip(manage(captain, null))).toMatchObject({ status: 403 });
        expect(yield* Effect.flip(manage(admin, data.captain))).toMatchObject({ status: 404 });
        expect(yield* Effect.flip(manage(admin, data.outsider))).toMatchObject({ status: 404 });
      }),
    ));

  test("rechecks the stored role without raising a request above its token grant", () =>
    run(({ data, member, confirm, withdrawTokenRole }) =>
      Effect.gen(function* () {
        const admin = member(data.admin);
        const token = { ...request(admin), ...signedInAs(admin, "token", "member") };
        expect(yield* confirm(token)).toMatchObject({
          role: "member",
          provisionedRole: "admin",
          tokenRole: "admin",
        });
        const adminToken = { ...request(admin), ...signedInAs(admin, "token", "admin") };
        expect((yield* confirm(adminToken)).role).toBe("admin");
        yield* withdrawTokenRole();
        expect(yield* confirm(adminToken)).toMatchObject({
          role: "member",
          provisionedRole: "admin",
          tokenRole: "member",
        });
      }),
    ));

  test("refuses an already signed-in caller after device revocation or deactivation", () =>
    run(({ data, member, confirm, revokeDevice, deactivateAdmin }) =>
      Effect.gen(function* () {
        const caller = request(member(data.admin));
        const paired: Caller = { ...caller, keyCredential: { id: data.device, scopes: ["api"] } };
        expect(yield* confirm(paired)).toMatchObject({ id: caller.id, role: "admin" });
        yield* revokeDevice();
        expect(yield* Effect.flip(confirm(paired))).toMatchObject({
          status: 403,
          detail: "The key credential that signed this request was revoked.",
        });
        yield* deactivateAdmin();
        expect(yield* Effect.flip(confirm(caller))).toMatchObject({
          status: 403,
          detail: "An active organisation membership is required.",
        });
      }),
    ));
}

describe("SQLite people store", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));
});

describe.skipIf(!testDatabase)("PostgreSQL people store", () => {
  cases((use) => withPostgres((db) => Effect.flatMap(postgresBackend(db), use)));
});
