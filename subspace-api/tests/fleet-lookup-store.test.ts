import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Database as PostgresDatabase, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import { findFleetPostgres } from "../src/stores/fleet-lookup/postgres";
import { findFleetSqlite } from "../src/stores/fleet-lookup/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One lookup, two native stores. Each scenario runs against a migrated SQLite file and a fresh
// PostgreSQL database with the same seeded fleets.

type FleetRow = typeof postgres.fleets.$inferSelect;

type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly alpha: string;
  readonly bravo: string;
  readonly bravoSlug: string;
  readonly charlie: string;
  readonly otherOrgAlpha: string;
  readonly foreign: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

type Backend = {
  readonly fixture: Fixture;
  lookup(organisationId: string, reference: string): Promise<readonly FleetRow[]>;
  withinTransaction(organisationId: string, reference: string): Promise<readonly FleetRow[]>;
  close(): Promise<void>;
};

function fleetFixture(): Fixture {
  return {
    org: crypto.randomUUID(),
    otherOrg: crypto.randomUUID(),
    // Sorts after Charlie's ID, so a lookup that loses ID precedence picks Charlie.
    alpha: "ffffffff-ffff-4fff-8fff-fffffffffff1",
    bravo: crypto.randomUUID(),
    // A slug that is itself a canonical UUID, with no fleet whose ID it is.
    bravoSlug: "00000000-0000-4000-8000-0000000000aa",
    charlie: "00000000-0000-4000-8000-000000000001",
    otherOrgAlpha: crypto.randomUUID(),
    foreign: crypto.randomUUID(),
    createdAt: new Date("2026-05-04T03:02:01.123Z"),
    updatedAt: new Date("2026-05-05T04:05:06.789Z"),
  };
}

/** The same rows seed both schemas, including a slug that duplicates another fleet's ID. */
function fleetRows(fixture: Fixture) {
  return [
    // Inserted first, so even an unordered read returns the slug row before the ID row.
    {
      id: fixture.charlie,
      organisationId: fixture.org,
      slug: fixture.alpha,
      name: "Charlie fleet",
      version: 3,
      createdAt: fixture.createdAt,
      updatedAt: fixture.updatedAt,
    },
    {
      id: fixture.alpha,
      organisationId: fixture.org,
      slug: "alpha",
      name: "Alpha fleet",
      ircHost: "irc.alpha.example.com",
      ircPort: 6697,
      ircTls: true,
      ircWebsocketUrl: "wss://irc.alpha.example.com/webirc",
      starbaseChannel: "#alpha-starbase",
      commandChannel: "#alpha-command",
      fleetApiUrl: "https://alpha.example.com/api",
      agentsViewUrl: "https://alpha.example.com/agents",
      legacyRearAdmiralName: "Alpha Admiral",
      legacyCaptainNames: ["Alpha Captain"],
      vmHost: "alpha.example.com",
      version: 7,
      createdAt: fixture.createdAt,
      updatedAt: fixture.updatedAt,
    },
    {
      id: fixture.bravo,
      organisationId: fixture.org,
      slug: fixture.bravoSlug,
      name: "Bravo fleet",
      version: 2,
      createdAt: fixture.createdAt,
      updatedAt: fixture.updatedAt,
    },
    {
      id: fixture.otherOrgAlpha,
      organisationId: fixture.otherOrg,
      slug: "alpha",
      name: "Other organisation alpha",
      version: 4,
      createdAt: fixture.createdAt,
      updatedAt: fixture.updatedAt,
    },
    {
      id: fixture.foreign,
      organisationId: fixture.otherOrg,
      slug: "foreign",
      name: "Foreign fleet",
      version: 5,
      createdAt: fixture.createdAt,
      updatedAt: fixture.updatedAt,
    },
  ];
}

function organisations(fixture: Fixture) {
  return [
    { id: fixture.org, provider: "dev" as const, externalId: `fleet-${fixture.org}` },
    { id: fixture.otherOrg, provider: "dev" as const, externalId: `fleet-${fixture.otherOrg}` },
  ];
}

async function openSqliteBackend(): Promise<Backend> {
  const { path, drop } = await isolatedSqliteDatabase();
  const fixture = fleetFixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(openSqlite(path), (db) =>
        Effect.gen(function* () {
          yield* db.insert(sqlite.organisations).values(organisations(fixture));
          yield* db.insert(sqlite.fleets).values(fleetRows(fixture));
        }),
      ),
    ),
  );
  const run = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  return {
    fixture,
    lookup: (organisationId, reference) =>
      run((db) => findFleetSqlite(db, organisationId, reference)),
    withinTransaction: (organisationId, reference) =>
      run((db) => db.transaction((tx) => findFleetSqlite(tx, organisationId, reference))),
    close: drop,
  };
}

async function openPostgresBackend() {
  const database = await isolatedDatabase("fleet_lookup");
  const fixture = fleetFixture();
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* PostgresDatabase;
      yield* db.insert(postgres.organisations).values(organisations(fixture));
      yield* db.insert(postgres.fleets).values(fleetRows(fixture));
    }).pipe(Effect.provide(databaseLayer(database.url, 2))),
  );
  const run = <A, E>(use: (db: (typeof PostgresDatabase)["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.flatMap(PostgresDatabase, use).pipe(Effect.provide(databaseLayer(database.url, 2))),
    );
  const backend: Backend = {
    fixture,
    lookup: (organisationId, reference) =>
      run((db) => findFleetPostgres(db, organisationId, reference)),
    withinTransaction: (organisationId, reference) =>
      run((db) => db.transaction((tx) => findFleetPostgres(tx, organisationId, reference))),
    close: () => database.drop(),
  };
  return { backend, database };
}

function defineScenarios(getBackend: () => Backend) {
  test("finds a fleet by slug and returns its stored row", async () => {
    const { fixture, lookup } = getBackend();
    expect(await lookup(fixture.org, "alpha")).toEqual([
      {
        id: fixture.alpha,
        organisationId: fixture.org,
        slug: "alpha",
        name: "Alpha fleet",
        ircHost: "irc.alpha.example.com",
        ircPort: 6697,
        ircTls: true,
        ircWebsocketUrl: "wss://irc.alpha.example.com/webirc",
        starbaseChannel: "#alpha-starbase",
        commandChannel: "#alpha-command",
        fleetApiUrl: "https://alpha.example.com/api",
        agentsViewUrl: "https://alpha.example.com/agents",
        legacyRearAdmiralName: "Alpha Admiral",
        legacyCaptainNames: ["Alpha Captain"],
        vmHost: "alpha.example.com",
        version: 7,
        createdAt: fixture.createdAt,
        updatedAt: fixture.updatedAt,
      },
    ]);
  });

  test("matches a UUID reference in either case", async () => {
    const { fixture, lookup } = getBackend();
    expect((await lookup(fixture.org, fixture.alpha)).map(({ id }) => id)).toEqual([fixture.alpha]);
    expect((await lookup(fixture.org, fixture.alpha.toUpperCase())).map(({ id }) => id)).toEqual([
      fixture.alpha,
    ]);
  });

  test("falls back to a UUID-shaped slug only when no ID matches", async () => {
    const { fixture, lookup } = getBackend();
    expect((await lookup(fixture.org, fixture.bravoSlug)).map(({ id }) => id)).toEqual([
      fixture.bravo,
    ]);
    // Only the ID comparison is canonicalised; a slug is still compared exactly.
    expect(await lookup(fixture.org, fixture.bravoSlug.toUpperCase())).toEqual([]);
  });

  test("prefers the ID when it also matches another fleet's slug", async () => {
    const { fixture, lookup } = getBackend();
    expect((await lookup(fixture.org, fixture.alpha)).map(({ slug }) => slug)).toEqual(["alpha"]);
  });

  test("returns nothing for a missing reference", async () => {
    const { fixture, lookup } = getBackend();
    expect(await lookup(fixture.org, "missing")).toEqual([]);
  });

  test("scopes lookups to the organisation", async () => {
    const { fixture, lookup } = getBackend();
    expect(await lookup(fixture.org, fixture.otherOrgAlpha)).toEqual([]);
    expect(await lookup(fixture.org, fixture.foreign)).toEqual([]);
    expect((await lookup(fixture.org, "alpha")).map(({ id }) => id)).toEqual([fixture.alpha]);
    expect((await lookup(fixture.otherOrg, "alpha")).map(({ id }) => id)).toEqual([
      fixture.otherOrgAlpha,
    ]);
    expect(await lookup(fixture.otherOrg, fixture.alpha)).toEqual([]);
  });

  test("runs inside the caller's transaction", async () => {
    const { fixture, withinTransaction } = getBackend();
    expect((await withinTransaction(fixture.org, "alpha")).map(({ id }) => id)).toEqual([
      fixture.alpha,
    ]);
  });
}

describe("the SQLite fleet lookup store", () => {
  let backend: Backend | undefined;
  beforeAll(async () => {
    backend = await openSqliteBackend();
  });
  afterAll(async () => {
    await backend?.close();
  });

  defineScenarios(() => backend!);
});

describe.skipIf(!testDatabase)("the PostgreSQL fleet lookup store", () => {
  let backend: Backend | undefined;
  let database: Awaited<ReturnType<typeof isolatedDatabase>> | undefined;
  beforeAll(async () => {
    ({ backend, database } = await openPostgresBackend());
  });
  afterAll(async () => {
    await backend?.close();
  });

  defineScenarios(() => backend!);

  test("locks the looked-up row inside the caller's transaction", async () => {
    const rows = await Effect.runPromise(
      Effect.flatMap(PostgresDatabase, (db) =>
        db.transaction((tx) => findFleetPostgres(tx, backend!.fixture.org, "alpha", true)),
      ).pipe(Effect.provide(databaseLayer(database!.url, 2))),
    );
    expect(rows.map(({ id }) => id)).toEqual([backend!.fixture.alpha]);
  });
});
