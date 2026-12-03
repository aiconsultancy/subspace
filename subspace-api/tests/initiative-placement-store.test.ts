import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import * as sqlite from "../src/db/sqlite-schema";
import { initiativePlacements } from "../src/initiatives";
import * as postgres from "../src/schema";
import { initiativePlacementsSqlite } from "../src/stores/initiative-placement/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

function fixture() {
  const organisationId = crypto.randomUUID();
  const otherOrg = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const otherOwner = crypto.randomUUID();
  const fleetId = crypto.randomUUID();
  const nearFleet = crypto.randomUUID();
  const ids = Array.from({ length: 7 }, () => crypto.randomUUID());
  const near = crypto.randomUUID();
  const cycle = crypto.randomUUID();
  const cycleParent = crypto.randomUUID();
  const foreign = crypto.randomUUID();
  const initiative = { organisationId, ownerId, name: "Shared title" };
  return {
    organisationId,
    fleetId,
    nearFleet,
    ids,
    near,
    cycle,
    cycleParent,
    foreign,
    organisations: [organisationId, otherOrg].map((id) => ({
      id,
      provider: "dev" as const,
      externalId: id,
    })),
    users: [
      { id: ownerId, organisationId, subject: "owner", displayName: "Owner" },
      { id: otherOwner, organisationId: otherOrg, subject: "owner", displayName: "Other owner" },
    ],
    fleets: [
      { id: fleetId, organisationId, slug: "distant", name: "Distant fleet" },
      { id: nearFleet, organisationId, slug: "near", name: "Near fleet" },
    ],
    initiatives: [
      ...ids.map((id, index) => ({
        ...initiative,
        id,
        name: `Level ${index}`,
        parentId: ids[index - 1],
        archived: index === 0,
        fleetId: index === 0 ? fleetId : undefined,
      })),
      { ...initiative, id: near, parentId: ids[6], fleetId: nearFleet },
      { ...initiative, id: cycle, parentId: cycleParent, name: "Cyclic branch" },
      { ...initiative, id: cycleParent, parentId: cycle, name: "Cyclic parent", fleetId },
      { ...initiative, id: foreign, organisationId: otherOrg, ownerId: otherOwner },
    ],
  };
}

type Read = (selector: { id: string } | { name: string } | { fleetId: string }) => Effect.Effect<
  readonly {
    id: string;
    archived: boolean;
    fleetId: string | null;
    ancestorIds: readonly string[];
  }[],
  unknown
>;

function verify(data: ReturnType<typeof fixture>, read: Read) {
  return Effect.gen(function* () {
    const { ids, fleetId, nearFleet, near, cycle, cycleParent, foreign } = data;
    const archived = ids[5]!;
    const deep = ids[6]!;
    expect(yield* read({ id: archived.toUpperCase() })).toEqual([
      { id: archived, archived: true, fleetId, ancestorIds: ids.slice(0, 6).reverse() },
    ]);
    expect(yield* read({ id: deep })).toEqual([
      { id: deep, archived: false, fleetId, ancestorIds: ids.slice(1, 7).reverse() },
    ]);
    expect(yield* read({ name: "Shared title" })).toEqual([
      {
        id: near,
        archived: false,
        fleetId: nearFleet,
        ancestorIds: [near, ...ids.slice(2, 7).reverse()],
      },
    ]);
    expect(yield* read({ fleetId: nearFleet.toUpperCase() })).toEqual([
      {
        id: near,
        archived: false,
        fleetId: nearFleet,
        ancestorIds: [near, ...ids.slice(2, 7).reverse()],
      },
    ]);
    expect(yield* read({ id: cycle })).toEqual([
      { id: cycle, archived: false, fleetId, ancestorIds: [cycle, cycleParent] },
    ]);
    expect(yield* read({ id: foreign })).toEqual([]);
    expect(yield* read({ name: "shared title" })).toEqual([]);
  });
}

test("SQLite placement preserves scope, fleet inheritance and archive depth", () =>
  withSqlite((db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* tx.insert(sqlite.organisations).values(data.organisations);
        yield* tx.insert(sqlite.users).values(data.users);
        yield* tx.insert(sqlite.fleets).values(data.fleets);
        yield* tx.insert(sqlite.initiatives).values(data.initiatives);
        yield* verify(data, (selector) =>
          initiativePlacementsSqlite(tx, data.organisationId, selector),
        );
      }),
    ),
  ));

describe.skipIf(!testDatabase)("PostgreSQL initiative placement", () => {
  test("preserves scope, fleet inheritance and archive depth", async () => {
    const database = await isolatedDatabase("initiative_placement");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) =>
            Effect.gen(function* () {
              const data = fixture();
              yield* tx.insert(postgres.organisations).values(data.organisations);
              yield* tx.insert(postgres.users).values(data.users);
              yield* tx.insert(postgres.fleets).values(data.fleets);
              yield* tx.insert(postgres.initiatives).values(data.initiatives);
              yield* verify(data, (selector) =>
                initiativePlacements(tx, data.organisationId, selector),
              );
            }),
          ),
        ).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
