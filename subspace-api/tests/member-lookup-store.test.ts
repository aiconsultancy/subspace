import { agentNameValues } from "../src/db/sqlite-agent-name";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { type PrincipalIdentity } from "../src/auth";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import { findSignedInMember, keyOnlySubject, pairedSubject } from "../src/identity";
import * as postgres from "../src/schema";
import {
  type MemberRow,
  type SignedInMember,
  type SignInAccount,
} from "../src/stores/member-lookup/lookup";
import { findSignedInMemberPostgres } from "../src/stores/member-lookup/postgres";
import { findSignedInMemberSqlite } from "../src/stores/member-lookup/sqlite";
import { memberEditsPostgres } from "../src/stores/member-registration/postgres";
import { memberEditsSqlite } from "../src/stores/member-registration/sqlite";
import { devBootstrapEditsPostgres } from "../src/stores/dev-bootstrap/postgres";
import { devBootstrapEditsSqlite } from "../src/stores/dev-bootstrap/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One lookup, two native stores. Each scenario runs against a migrated SQLite file and a fresh
// PostgreSQL database seeded with the same members, so both backends answer the same way.

type PgDb = (typeof Database)["Service"];

const tenantA = "tenant-a";
const tenantB = "tenant-b";
const devOrganisation = "dev-organisation";
const workosOrganisation = "workos-organisation";

type Fixture = {
  readonly org: string;
  readonly otherTenantOrg: string;
  readonly devOrg: string;
  readonly alpha: string;
  readonly bridge: string;
  readonly ada: string;
  readonly adaInOtherTenant: string;
  readonly bea: string;
  readonly paired: string;
  readonly captain: string;
  readonly placed: string;
  readonly fleetOnly: string;
  readonly legacy: string;
  readonly linker: string;
  readonly shadow: string;
  readonly lapsed: string;
};

function newFixture(): Fixture {
  const id = () => crypto.randomUUID();
  return {
    org: id(),
    otherTenantOrg: id(),
    devOrg: id(),
    alpha: id(),
    bridge: id(),
    ada: id(),
    adaInOtherTenant: id(),
    bea: id(),
    paired: id(),
    captain: id(),
    placed: id(),
    fleetOnly: id(),
    legacy: id(),
    linker: id(),
    shadow: id(),
    lapsed: id(),
  };
}

/** The same rows seed both schemas, in the order their foreign keys need. */
function rows(f: Fixture) {
  return {
    organisations: [
      { id: f.org, provider: "entra" as const, externalId: tenantA },
      { id: f.otherTenantOrg, provider: "entra" as const, externalId: tenantB },
      { id: f.devOrg, provider: "dev" as const, externalId: devOrganisation },
    ],
    fleets: [{ id: f.alpha, organisationId: f.org, slug: "alpha", name: "Alpha fleet" }],
    ships: [{ id: f.bridge, organisationId: f.org, fleetId: f.alpha, name: "Bridge" }],
    people: [
      { id: f.ada, organisationId: f.org, subject: "ada-sub", displayName: "Ada Lead" },
      {
        id: f.adaInOtherTenant,
        organisationId: f.otherTenantOrg,
        subject: "ada-sub",
        displayName: "Ada Abroad",
      },
      {
        id: f.bea,
        organisationId: f.org,
        subject: "bea-sub",
        displayName: "Bea Inactive",
        active: false,
      },
      {
        id: f.paired,
        organisationId: f.org,
        subject: pairedSubject(f.paired),
        displayName: "Pat Paired",
      },
      {
        id: f.placed,
        organisationId: f.org,
        subject: "placed-sub",
        displayName: "Pia Placed",
        agentFleet: "legacy-fleet",
        agentShip: "legacy-ship",
        agentFleetId: f.alpha,
        agentShipId: f.bridge,
      },
      {
        id: f.fleetOnly,
        organisationId: f.org,
        subject: "fleet-only-sub",
        displayName: "Fay Fleet",
        agentFleet: "legacy-fleet",
        agentShip: "legacy-ship",
        agentFleetId: f.alpha,
      },
      {
        id: f.legacy,
        organisationId: f.org,
        subject: "legacy-sub",
        displayName: "Lee Legacy",
        agentFleet: "legacy-fleet",
        agentShip: "legacy-ship",
      },
      {
        id: f.linker,
        organisationId: f.devOrg,
        subject: "linker-sub",
        displayName: "Lin Linker",
      },
      {
        id: f.shadow,
        organisationId: f.devOrg,
        subject: "shadow-sub",
        displayName: "Sam Shadow",
      },
      {
        id: f.lapsed,
        organisationId: f.devOrg,
        subject: "lapsed-sub",
        displayName: "Len Lapsed",
        active: false,
      },
    ],
    captain: {
      id: f.captain,
      organisationId: f.org,
      subject: keyOnlySubject(f.captain),
      ...agentNameValues({ name: "Captain One" }),
      agentRank: "captain" as const,
      agentFleet: "alpha",
      agentFleetId: f.alpha,
      agentModel: "model",
      agentIrcNick: "captain-one",
      username: "captain-one",
      registeredById: f.ada,
    },
    links: [
      {
        organisationId: f.devOrg,
        userId: f.linker,
        provider: "entra" as const,
        externalOrganisation: tenantA,
        subject: "linked-sub",
      },
      {
        organisationId: f.devOrg,
        userId: f.linker,
        provider: "workos" as const,
        externalOrganisation: workosOrganisation,
        subject: "linked-sub",
      },
      {
        organisationId: f.devOrg,
        userId: f.shadow,
        provider: "entra" as const,
        externalOrganisation: tenantA,
        subject: "ada-sub",
      },
      {
        organisationId: f.devOrg,
        userId: f.lapsed,
        provider: "entra" as const,
        externalOrganisation: tenantA,
        subject: "lapsed-account-sub",
      },
    ],
  };
}

function seedSqlite(db: SqliteDatabase, f: Fixture) {
  const seed = rows(f);
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(seed.organisations);
    yield* db.insert(sqlite.fleets).values(seed.fleets);
    yield* db
      .insert(sqlite.ships)
      .values(seed.ships.map((ship) => ({ ...ship, ...shipNameValues(ship) })));
    yield* db.insert(sqlite.users).values(seed.people);
    yield* db.insert(sqlite.users).values(seed.captain);
    yield* db.insert(sqlite.memberIdentities).values(seed.links);
  });
}

function seedPostgres(db: PgDb, f: Fixture) {
  const seed = rows(f);
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(seed.organisations);
    yield* db.insert(postgres.fleets).values(seed.fleets);
    yield* db.insert(postgres.ships).values(seed.ships);
    yield* db.insert(postgres.users).values(seed.people);
    yield* db.insert(postgres.users).values(seed.captain);
    yield* db.insert(postgres.memberIdentities).values(seed.links);
  });
}

type Backend = {
  readonly fixture: Fixture;
  find(account: SignInAccount): Promise<SignedInMember | undefined>;
  findWithinTransaction(account: SignInAccount): Promise<SignedInMember | undefined>;
  stored(organisationId: string, subject: string): Promise<readonly (MemberRow | undefined)[]>;
  close(): Promise<void>;
};

const account = (
  provider: SignInAccount["provider"],
  externalOrganisation: string,
  subject: string,
): SignInAccount => ({ provider, externalOrganisation, subject });

async function sqliteBackend(): Promise<Backend> {
  const { path, drop } = await isolatedSqliteDatabase();
  const fixture = newFixture();
  await Effect.runPromise(
    Effect.scoped(Effect.flatMap(openSqlite(path), (db) => seedSqlite(db, fixture))),
  );
  const run = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  return {
    fixture,
    find: (signIn) => run((db) => findSignedInMemberSqlite(db, signIn)),
    findWithinTransaction: (signIn) =>
      run((db) => db.transaction((tx) => findSignedInMemberSqlite(tx, signIn))),
    stored: (organisationId, subject) =>
      run((db) =>
        db.transaction((tx) =>
          Effect.all([
            memberEditsSqlite(tx, () => Effect.void).memberBySubject(organisationId, subject),
            devBootstrapEditsSqlite(tx, () => Effect.void).memberWithSubject(
              organisationId,
              subject,
            ),
          ]),
        ),
      ),
    close: drop,
  };
}

async function postgresBackend() {
  const database = await isolatedDatabase("member_lookup");
  const fixture = newFixture();
  const layer = databaseLayer(database.url, 4);
  const run = <A, E>(program: Effect.Effect<A, E, Database | SelectedDatabase>) =>
    Effect.runPromise(program.pipe(Effect.provide(layer)));
  await run(Effect.flatMap(Database, (db) => seedPostgres(db, fixture)));
  return {
    fixture,
    find: (signIn: SignInAccount) =>
      run(Effect.flatMap(Database, (db) => findSignedInMemberPostgres(db, signIn))),
    findWithinTransaction: (signIn: SignInAccount) =>
      run(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) => findSignedInMemberPostgres(tx, signIn)),
        ),
      ),
    stored: (organisationId: string, subject: string) =>
      run(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) =>
            Effect.all([
              memberEditsPostgres(tx).memberBySubject(organisationId, subject),
              devBootstrapEditsPostgres(tx).memberWithSubject(organisationId, subject),
            ]),
          ),
        ),
      ),
    signIn: (identity: PrincipalIdentity) => run(findSignedInMember(identity)),
    signInWithinTransaction: (identity: PrincipalIdentity) =>
      run(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) =>
            findSignedInMember(identity).pipe(
              Effect.provideService(SelectedDatabase, { backend: "postgres", db: tx }),
            ),
          ),
        ),
      ),
    close: () => database.drop(),
  };
}

function lookupTests(open: () => Promise<Backend>) {
  let backend: Backend;
  let f: Fixture;
  beforeAll(async () => {
    backend = await open();
    f = backend.fixture;
  }, 60_000);
  afterAll(async () => {
    await backend.close();
  });

  test("registration and development read exact stored subjects without sign-in filters or joins", async () => {
    for (const [organisationId, subject, expected] of [
      [f.org, "ada-sub", { id: f.ada, organisationId: f.org }],
      [f.otherTenantOrg, "ada-sub", { id: f.adaInOtherTenant, organisationId: f.otherTenantOrg }],
      [f.org, "bea-sub", { id: f.bea, active: false }],
      [f.org, pairedSubject(f.paired), { id: f.paired }],
      [f.org, keyOnlySubject(f.captain), { id: f.captain, agentRank: "captain" }],
      [f.org, "placed-sub", { id: f.placed, agentFleet: "legacy-fleet", agentShip: "legacy-ship" }],
    ] as const) {
      const found = await backend.stored(organisationId, subject);
      expect(found[0]).toEqual(found[1]);
      for (const row of found) {
        expect(row).toMatchObject({ ...expected, subject });
        expect(row!.createdAt).toBeInstanceOf(Date);
        expect(row!.updatedAt).toBeInstanceOf(Date);
        expect(row).toHaveProperty("tokenRole");
        expect(row).toHaveProperty("registeredById");
      }
    }
    for (const subject of ["unknown-sub", "linked-sub", "lapsed-account-sub", "ADA-SUB"]) {
      expect(await backend.stored(f.org, subject)).toEqual([undefined, undefined]);
    }
    expect(await backend.stored(f.otherTenantOrg, "bea-sub")).toEqual([undefined, undefined]);
  });

  test("finds the member registered under the account in its provider organisation", async () => {
    expect(await backend.find(account("entra", tenantA, "ada-sub"))).toMatchObject({
      linked: false,
      member: { id: f.ada, organisationId: f.org, displayName: "Ada Lead", active: true },
    });
  });

  test("finds a member through a link to an account of a linkable provider, as linked", async () => {
    expect(await backend.find(account("entra", tenantA, "linked-sub"))).toMatchObject({
      linked: true,
      member: { id: f.linker, organisationId: f.devOrg, displayName: "Lin Linker" },
    });
    expect(await backend.find(account("workos", workosOrganisation, "linked-sub"))).toMatchObject({
      linked: true,
      member: { id: f.linker, organisationId: f.devOrg },
    });
  });

  test("prefers the registered member over a member that linked the same account", async () => {
    expect(await backend.find(account("entra", tenantA, "ada-sub"))).toMatchObject({
      linked: false,
      member: { id: f.ada },
    });
  });

  test("matches an account only within its own provider and organisation", async () => {
    expect(await backend.find(account("entra", tenantB, "ada-sub"))).toMatchObject({
      linked: false,
      member: { id: f.adaInOtherTenant, organisationId: f.otherTenantOrg },
    });
    expect(await backend.find(account("entra", tenantB, "linked-sub"))).toBeUndefined();
    expect(await backend.find(account("workos", tenantA, "linked-sub"))).toBeUndefined();
    expect(await backend.find(account("workos", tenantA, "ada-sub"))).toBeUndefined();
    expect(await backend.find(account("entra", tenantA, "unknown-sub"))).toBeUndefined();
  });

  test("a provider whose accounts are never linked matches only its registered members", async () => {
    expect(await backend.find(account("dev", devOrganisation, "linker-sub"))).toMatchObject({
      linked: false,
      member: { id: f.linker, organisationId: f.devOrg },
    });
    expect(await backend.find(account("dev", devOrganisation, "linked-sub"))).toBeUndefined();
  });

  test("refuses the reserved key-only and paired subjects, even where a member holds them", async () => {
    expect(
      await backend.find(account("entra", tenantA, keyOnlySubject(f.captain))),
    ).toBeUndefined();
    expect(await backend.find(account("entra", tenantA, pairedSubject(f.paired)))).toBeUndefined();
  });

  test("places a member at the fleet and ship their references name, else at the legacy names", async () => {
    expect(await backend.find(account("entra", tenantA, "placed-sub"))).toMatchObject({
      member: { agentFleet: "alpha", agentShip: "Bridge" },
    });
    expect(await backend.find(account("entra", tenantA, "fleet-only-sub"))).toMatchObject({
      member: { agentFleet: "alpha", agentShip: "legacy-ship" },
    });
    expect(await backend.find(account("entra", tenantA, "legacy-sub"))).toMatchObject({
      member: { agentFleet: "legacy-fleet", agentShip: "legacy-ship" },
    });
    expect(await backend.find(account("entra", tenantA, "ada-sub"))).toMatchObject({
      member: { agentFleet: null, agentShip: null },
    });
  });

  test("returns an inactive member as found, registered or linked", async () => {
    expect(await backend.find(account("entra", tenantA, "bea-sub"))).toMatchObject({
      linked: false,
      member: { id: f.bea, active: false },
    });
    expect(await backend.find(account("entra", tenantA, "lapsed-account-sub"))).toMatchObject({
      linked: true,
      member: { id: f.lapsed, active: false },
    });
  });

  test("reads the same member inside the caller's transaction", async () => {
    expect(await backend.findWithinTransaction(account("entra", tenantA, "ada-sub"))).toEqual(
      await backend.find(account("entra", tenantA, "ada-sub")),
    );
    expect(
      await backend.findWithinTransaction(account("entra", tenantA, "linked-sub")),
    ).toMatchObject({ linked: true, member: { id: f.linker } });
  });
}

describe("signed-in member lookup on a migrated SQLite file", () => {
  lookupTests(sqliteBackend);
});

describe.skipIf(!testDatabase)("signed-in member lookup on a fresh PostgreSQL database", () => {
  lookupTests(postgresBackend);
});

describe.skipIf(!testDatabase)("the sign-in lookup in identity.ts on PostgreSQL", () => {
  let backend: Awaited<ReturnType<typeof postgresBackend>>;
  beforeAll(async () => {
    backend = await postgresBackend();
  });
  afterAll(async () => {
    await backend.close();
  });

  test("finds the registered and linked members through the database service", async () => {
    expect(
      await backend.signIn({
        provider: "entra",
        externalOrganisation: tenantA,
        subject: "ada-sub",
      }),
    ).toMatchObject({ linked: false, member: { id: backend.fixture.ada } });
    expect(
      await backend.signIn({
        provider: "entra",
        externalOrganisation: tenantA,
        subject: "linked-sub",
      }),
    ).toMatchObject({ linked: true, member: { id: backend.fixture.linker } });
  });

  test("refuses the reserved subjects and reads inside a supplied transaction", async () => {
    expect(
      await backend.signIn({
        provider: "entra",
        externalOrganisation: tenantA,
        subject: keyOnlySubject(backend.fixture.captain),
      }),
    ).toBeUndefined();
    expect(
      await backend.signInWithinTransaction({
        provider: "entra",
        externalOrganisation: tenantA,
        subject: "linked-sub",
      }),
    ).toMatchObject({ linked: true, member: { id: backend.fixture.linker } });
  });
});
