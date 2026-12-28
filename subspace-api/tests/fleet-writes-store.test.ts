import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { sqliteComparisonKey } from "../src/db/sqlite-lowercase";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import * as sqlite from "../src/db/sqlite-schema";
import type { CreateFleet } from "../src/fleets";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type { FleetWriteTransaction } from "../src/stores/fleet-writes/contract";
import {
  createFleetWith,
  createShipWith,
  renameShipWith,
  updateFleetWith,
} from "../src/stores/fleet-writes/policy";
import { runFleetWritesPostgres } from "../src/stores/fleet-writes/postgres";
import { runFleetWritesSqlite } from "../src/stores/fleet-writes/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type CreateFleetPayload = typeof CreateFleet.Type;

type FleetRecord = {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly version: number;
  readonly fleetApiUrl: string | null;
};
type ShipRecord = {
  readonly id: string;
  readonly name: string;
  readonly channel: string | null;
  readonly version: number;
};
type Backend = {
  readonly setup: () => Effect.Effect<void, unknown>;
  readonly transact: FleetWriteTransaction;
  readonly member: (id: string) => Effect.Effect<Member, unknown>;
  readonly fleet: (slug: string) => Effect.Effect<FleetRecord | undefined, unknown>;
  readonly ships: (fleetId: string) => Effect.Effect<ShipRecord[], unknown>;
};
type Harness = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xf00000 + n).toString(16).padStart(12, "0")}`;

const ids = {
  org: id(1),
  foreignOrg: id(2),
  owner: id(3),
  member: id(4),
  captain: id(5),
  foreign: id(6),
  alpha: id(10),
  beta: id(11),
  foreignFleet: id(12),
  bridge: id(20),
};

const injected = () => new Error("injected after the write");
const fails = (effect: Effect.Effect<unknown, unknown>) =>
  Effect.map(Effect.exit(effect), Exit.isFailure);
const refusedWith =
  (expected: Record<string, unknown>) => (effect: Effect.Effect<unknown, unknown>) =>
    Effect.map(Effect.flip(effect), (error) => {
      expect(error).toMatchObject(expected);
    });

const fleetPayload = (slug: string, name = slug): CreateFleetPayload => ({
  slug,
  name,
  ircHost: "irc.example.com",
  ircPort: 6697,
  ircTls: true,
});

const seedOrganisations = [
  { id: ids.org, provider: "dev" as const, externalId: "fleet-writes" },
  { id: ids.foreignOrg, provider: "dev" as const, externalId: "fleet-writes-foreign" },
];
const seedUsers = [
  {
    id: ids.owner,
    organisationId: ids.org,
    subject: "owner",
    displayName: "Owner",
    role: "admin" as const,
  },
  { id: ids.member, organisationId: ids.org, subject: "member", displayName: "Member" },
  {
    id: ids.captain,
    organisationId: ids.org,
    subject: "captain",
    ...agentNameValues({ name: "Pioneer" }),
    agentRank: "captain" as const,
    agentFleet: "alpha",
    agentFleetId: ids.alpha,
    agentShipId: ids.bridge,
    agentModel: "example-model",
    agentIrcNick: "Pioneer",
    username: "Pioneer",
    registeredById: ids.owner,
  },
  { id: ids.foreign, organisationId: ids.foreignOrg, subject: "foreign", displayName: "Foreign" },
];
const seedFleets = [
  { id: ids.alpha, organisationId: ids.org, slug: "alpha", name: "Alpha fleet" },
  { id: ids.beta, organisationId: ids.org, slug: "beta", name: "Beta fleet" },
  { id: ids.foreignFleet, organisationId: ids.foreignOrg, slug: "foreign", name: "Foreign fleet" },
];
const seedShips = [
  { id: ids.bridge, organisationId: ids.org, fleetId: ids.alpha, name: "Bridge", channel: null },
];

function cases(harness: Harness) {
  test("existence uses only the tenant's exact UUID on the owning write transaction", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.transact((store) =>
          Effect.gen(function* () {
            expect(yield* store.fleetExists(ids.org.toUpperCase(), ids.alpha.toUpperCase())).toBe(
              true,
            );
            expect(yield* store.fleetExists(ids.org, ids.foreignFleet)).toBe(false);
            const created = yield* store.insertFleet({
              organisationId: ids.org,
              ...fleetPayload(ids.foreignFleet),
            });
            expect(created).not.toBeNull();
            expect(yield* store.fleetExists(ids.org, created!.id.toUpperCase())).toBe(true);
            expect(yield* store.fleetExists(ids.org, ids.foreignFleet)).toBe(false);
            expect(yield* store.fleetExists(ids.org, id(98))).toBe(false);
          }),
        );
      }),
    ));

  test("an administrator creates a fleet, and a duplicate slug is refused", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const owner = yield* backend.member(ids.owner);
        const created = yield* createFleetWith(
          backend.transact,
          owner,
          fleetPayload("gamma", "Gamma"),
        );
        expect(created).toMatchObject({
          slug: "gamma",
          name: "Gamma",
          version: 1,
          ircHost: "irc.example.com",
          ircPort: 6697,
          ircTls: true,
          agents: [],
          ships: [],
        });
        yield* refusedWith({ status: 409, detail: "A fleet already has that slug." })(
          createFleetWith(backend.transact, owner, fleetPayload("gamma", "Again")),
        );
        expect((yield* backend.fleet("gamma"))?.name).toBe("Gamma");
      }),
    ));

  test("members, agents and their edits are refused before any fleet write", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const member = yield* backend.member(ids.member);
        const captain = yield* backend.member(ids.captain);
        for (const actor of [member, captain])
          yield* refusedWith({
            status: 403,
            detail: "Fleet creation requires a human Subspace administrator.",
          })(createFleetWith(backend.transact, actor, fleetPayload("gamma")));
        for (const actor of [member, captain])
          yield* refusedWith({
            status: 403,
            detail: "Fleet changes require organisation admin access.",
          })(updateFleetWith(backend.transact, actor, "alpha", { name: "Changed" }));
        expect(yield* backend.fleet("gamma")).toBeUndefined();
        expect((yield* backend.fleet("alpha"))?.name).toBe("Alpha fleet");
      }),
    ));

  test("an edit changes the fleet under its version, skips a no-op and refuses stale or colliding edits", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const owner = yield* backend.member(ids.owner);
        const renamed = yield* updateFleetWith(backend.transact, owner, "alpha", {
          name: "Alpha renamed",
          version: 1,
        });
        expect(renamed).toMatchObject({
          name: "Alpha renamed",
          version: 2,
          agents: [
            expect.objectContaining({
              userId: ids.captain,
              name: "Pioneer",
              rank: "captain",
              shipId: ids.bridge,
              ship: "Bridge",
            }),
          ],
          ships: [{ id: ids.bridge, name: "Bridge", channel: null }],
        });

        const same = yield* updateFleetWith(backend.transact, owner, "alpha", {
          name: "Alpha renamed",
        });
        expect(same).toEqual(renamed);

        yield* refusedWith({
          status: 409,
          detail: "The fleet changed. Reload it and retry. Current version is 2.",
          currentVersion: 2,
        })(updateFleetWith(backend.transact, owner, "alpha", { name: "Stale", version: 1 }));
        yield* refusedWith({ status: 409, detail: "A fleet already has that slug." })(
          updateFleetWith(backend.transact, owner, "alpha", { slug: "beta" }),
        );
        yield* refusedWith({ status: 404, detail: "Fleet not found." })(
          updateFleetWith(backend.transact, owner, "missing", { name: "Missing" }),
        );
        yield* refusedWith({
          status: 400,
          errors: { fleet: ["Supply at least one fleet field."] },
        })(updateFleetWith(backend.transact, owner, "alpha", {}));

        expect(yield* backend.fleet("alpha")).toMatchObject({ name: "Alpha renamed", version: 2 });
      }),
    ));

  test("an edit stores a Fleet API address in its normal form", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const owner = yield* backend.member(ids.owner);
        const edited = yield* updateFleetWith(backend.transact, owner, "alpha", {
          fleetApiUrl: "https://Fleet.Example.com/api/",
        });
        expect(edited).toMatchObject({
          fleetApiUrl: "https://fleet.example.com/api",
          version: 2,
        });
      }),
    ));

  test("a ship follows the channel rule, and a duplicate name is refused by case", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const owner = yield* backend.member(ids.owner);
        const member = yield* backend.member(ids.member);
        const captain = yield* backend.member(ids.captain);

        const scout = yield* createShipWith(backend.transact, member, ids.alpha, "Scout");
        expect(scout).toMatchObject({ name: "Scout", channel: null, version: 1 });
        yield* refusedWith({
          status: 403,
          detail: "Setting a ship's channel requires organisation admin access.",
        })(createShipWith(backend.transact, member, ids.alpha, "Ferry", "#ferry"));
        yield* refusedWith({ status: 403, detail: "Only humans may manage fleets and ships." })(
          createShipWith(backend.transact, captain, ids.alpha, "Lookout"),
        );
        yield* refusedWith({ status: 404, detail: "Fleet not found." })(
          createShipWith(backend.transact, owner, id(98), "Lost"),
        );
        yield* refusedWith({ status: 409, detail: "A ship in this fleet already has that name." })(
          createShipWith(backend.transact, owner, ids.alpha, "scout"),
        );
        yield* refusedWith({ status: 409, detail: "A ship in this fleet already has that name." })(
          createShipWith(backend.transact, owner, ids.alpha, "BRIDGE"),
        );
        yield* createShipWith(backend.transact, owner, ids.alpha, "Ärger");
        yield* refusedWith({ status: 409, detail: "A ship in this fleet already has that name." })(
          createShipWith(backend.transact, owner, ids.alpha, "ärger"),
        );
        const withChannel = yield* createShipWith(
          backend.transact,
          owner,
          ids.beta,
          "Scout",
          "#scout",
        );
        expect(withChannel).toMatchObject({ name: "Scout", channel: "#scout" });
        expect(withChannel).not.toHaveProperty("nameKey");

        expect((yield* backend.ships(ids.alpha)).map(({ name }) => name).sort()).toEqual([
          "Bridge",
          "Scout",
          "Ärger",
        ]);
      }),
    ));

  test("a rename changes the ship under its version, skips a no-op and refuses stale, colliding or channel edits", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const owner = yield* backend.member(ids.owner);
        const member = yield* backend.member(ids.member);
        const captain = yield* backend.member(ids.captain);
        yield* createShipWith(backend.transact, owner, ids.alpha, "Scout");

        const renamed = yield* renameShipWith(backend.transact, member, ids.bridge, {
          name: "Bridge Two",
          version: 1,
        });
        expect(renamed).toMatchObject({ name: "Bridge Two", version: 2, channel: null });

        const same = yield* renameShipWith(backend.transact, member, ids.bridge, {
          name: "Bridge Two",
        });
        expect(same).toMatchObject({ name: "Bridge Two", version: 2 });

        yield* refusedWith({
          status: 409,
          detail: "The ship changed. Reload it and retry. Current version is 2.",
          currentVersion: 2,
        })(renameShipWith(backend.transact, member, ids.bridge, { name: "Stale", version: 1 }));
        yield* refusedWith({
          status: 403,
          detail: "Setting a ship's channel requires organisation admin access.",
        })(
          renameShipWith(backend.transact, member, ids.bridge, {
            name: "Bridge Two",
            channel: "#b",
          }),
        );
        yield* refusedWith({ status: 409, detail: "A ship in this fleet already has that name." })(
          renameShipWith(backend.transact, owner, ids.bridge, { name: "scout" }),
        );
        yield* refusedWith({ status: 403, detail: "Only humans may manage fleets and ships." })(
          renameShipWith(backend.transact, captain, ids.bridge, { name: "Captain" }),
        );
        yield* refusedWith({ status: 404, detail: "Ship not found." })(
          renameShipWith(backend.transact, owner, id(99), { name: "Ghost" }),
        );

        const caseOnly = yield* renameShipWith(backend.transact, owner, ids.bridge, {
          name: "BRIDGE TWO",
        });
        expect(caseOnly).toMatchObject({ name: "BRIDGE TWO", version: 3 });
        const other = yield* createShipWith(backend.transact, owner, ids.beta, "Scout");
        expect(other).toMatchObject({ name: "Scout" });
      }),
    ));

  test("a write that fails after its change rolls the change back", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const owner = yield* backend.member(ids.owner);
        const failAfter: FleetWriteTransaction = (work) =>
          backend.transact((store) => Effect.andThen(work(store), Effect.die(injected())));

        expect(yield* fails(createFleetWith(failAfter, owner, fleetPayload("rolled")))).toBe(true);
        expect(yield* backend.fleet("rolled")).toBeUndefined();

        expect(yield* fails(createShipWith(failAfter, owner, ids.alpha, "Stray"))).toBe(true);
        expect((yield* backend.ships(ids.alpha)).map(({ name }) => name)).toEqual(["Bridge"]);

        expect(
          yield* fails(renameShipWith(failAfter, owner, ids.bridge, { name: "Renamed" })),
        ).toBe(true);
        expect((yield* backend.ships(ids.alpha)).find(({ id }) => id === ids.bridge)).toMatchObject(
          { name: "Bridge", version: 1 },
        );

        expect(yield* fails(updateFleetWith(failAfter, owner, "alpha", { name: "Gone" }))).toBe(
          true,
        );
        expect(yield* backend.fleet("alpha")).toMatchObject({ name: "Alpha fleet", version: 1 });
      }),
    ));

  test("a ship insert that breaks a foreign key fails rather than reporting a duplicate name", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const error = yield* Effect.flip(
          backend.transact((store) =>
            store.insertShip({
              organisationId: ids.foreignOrg,
              fleetId: ids.alpha,
              name: "Stray",
            }),
          ),
        );
        expect(error).not.toMatchObject({ status: 409 });
        expect((yield* backend.ships(ids.alpha)).map(({ name }) => name)).toEqual(["Bridge"]);
      }),
    ));
}

function sqliteBackend(db: SqliteDatabase): Backend {
  return {
    setup: () =>
      Effect.gen(function* () {
        yield* db.insert(sqlite.organisations).values(seedOrganisations);
        yield* db.insert(sqlite.fleets).values(seedFleets);
        yield* db
          .insert(sqlite.ships)
          .values(seedShips.map((ship) => ({ ...ship, ...shipNameValues(ship) })));
        yield* db.insert(sqlite.users).values(seedUsers);
      }),
    transact: runFleetWritesSqlite(db, () => Effect.void),
    member: (memberId) =>
      db
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.id, memberId))
        .pipe(Effect.map(([row]) => row!)),
    fleet: (slug) =>
      db
        .select()
        .from(sqlite.fleets)
        .where(and(eq(sqlite.fleets.organisationId, ids.org), eq(sqlite.fleets.slug, slug)))
        .pipe(Effect.map(([row]) => row)),
    ships: (fleetId) =>
      db
        .select()
        .from(sqlite.ships)
        .where(eq(sqlite.ships.fleetId, fleetId))
        .pipe(
          Effect.map((rows) =>
            rows.map(({ id, name, channel, version }) => ({ id, name, channel, version })),
          ),
        ),
  };
}

function postgresBackend(db: (typeof Database)["Service"]): Backend {
  return {
    setup: () =>
      Effect.gen(function* () {
        yield* db.insert(postgres.organisations).values(seedOrganisations);
        yield* db.insert(postgres.fleets).values(seedFleets);
        yield* db.insert(postgres.ships).values(seedShips);
        yield* db.insert(postgres.users).values(seedUsers);
      }),
    transact: runFleetWritesPostgres(db),
    member: (memberId) =>
      db
        .select()
        .from(postgres.users)
        .where(eq(postgres.users.id, memberId))
        .pipe(Effect.map(([row]) => row!)),
    fleet: (slug) =>
      db
        .select()
        .from(postgres.fleets)
        .where(and(eq(postgres.fleets.organisationId, ids.org), eq(postgres.fleets.slug, slug)))
        .pipe(Effect.map(([row]) => row)),
    ships: (fleetId) =>
      db
        .select()
        .from(postgres.ships)
        .where(eq(postgres.ships.fleetId, fleetId))
        .pipe(
          Effect.map((rows) =>
            rows.map(({ id, name, channel, version }) => ({ id, name, channel, version })),
          ),
        ),
  };
}

describe("SQLite fleet writes", () => {
  cases((use) => withSqlite((db) => use(sqliteBackend(db))));

  test("stores each ship name with its comparison key through creation and rename", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const backend = sqliteBackend(db);
        yield* backend.setup();
        const owner = yield* backend.member(ids.owner);
        const created = yield* createShipWith(backend.transact, owner, ids.alpha, "Ärger");
        const keyOf = (shipId: string) =>
          db
            .select({ name: sqlite.ships.name, nameKey: sqlite.ships.nameKey })
            .from(sqlite.ships)
            .where(eq(sqlite.ships.id, shipId))
            .pipe(Effect.map(([row]) => row));
        expect(yield* keyOf(created.id)).toEqual({ name: "Ärger", nameKey: "ärger" });
        yield* renameShipWith(backend.transact, owner, created.id, { name: "ÄRGER" });
        expect(yield* keyOf(created.id)).toEqual({ name: "ÄRGER", nameKey: "ärger" });
      }),
    );
  });

  test("matches ship names by the reference image's Unicode case, not by full case folding", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const backend = sqliteBackend(db);
        yield* backend.setup();
        const owner = yield* backend.member(ids.owner);
        yield* createShipWith(backend.transact, owner, ids.alpha, "İZMİR");
        yield* refusedWith({ status: 409, detail: "A ship in this fleet already has that name." })(
          createShipWith(backend.transact, owner, ids.alpha, "izmir"),
        );
        yield* createShipWith(backend.transact, owner, ids.alpha, "Straße");
        yield* refusedWith({ status: 409, detail: "A ship in this fleet already has that name." })(
          createShipWith(backend.transact, owner, ids.alpha, "STRAẞE"),
        );
        yield* createShipWith(backend.transact, owner, ids.alpha, "STRASSE");
        yield* createShipWith(backend.transact, owner, ids.alpha, "ς");
        yield* createShipWith(backend.transact, owner, ids.alpha, "Σ");
        expect(sqliteComparisonKey("İZMİR")).toBe("izmir");
        expect(sqliteComparisonKey("STRAẞE")).toBe("straße");
        expect((yield* backend.ships(ids.alpha)).map(({ name }) => name).sort()).toEqual(
          ["Bridge", "STRASSE", "Straße", "Σ", "ς", "İZMİR"].sort(),
        );
      }),
    );
  });
});

describe.skipIf(!testDatabase)("PostgreSQL fleet writes", () => {
  cases(async (use) => {
    const database = await isolatedDatabase("fleet_writes_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => use(postgresBackend(db))).pipe(
          Effect.provide(databaseLayer(database.url)),
        ),
      );
    } finally {
      await database.drop();
    }
  });
});
