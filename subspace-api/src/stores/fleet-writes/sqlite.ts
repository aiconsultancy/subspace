import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { shipNameChanges, shipNameValues } from "../../db/sqlite-ship-name";
import { hasConstraint } from "../../fleets";
import { findFleetSqlite } from "../fleet-lookup/sqlite";
import { loadFleetReadsSqlite } from "../fleet-reads/sqlite";
import type { FleetWriteStore, FleetWriteTransaction } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

// SQLite names a table's UNIQUE constraints by their columns, as the driver reports them.
const fleetSlugConstraint = "fleets.organisation_id, fleets.slug";
const shipNameConstraint = "ships.fleet_id, ships.name_key";

/**
 * The SQLite fleet and ship writes, inside the caller's BEGIN IMMEDIATE transaction. That lock is
 * held for the whole change, so the organisation and ship locks PostgreSQL takes are not needed.
 */
export function fleetWritesSqlite(tx: SqliteTransaction): FleetWriteStore {
  return {
    lockOrganisation: () => Effect.void,
    findFleet: (organisationId, reference) =>
      findFleetSqlite(tx, canonical(organisationId), reference).pipe(Effect.map(([row]) => row)),
    fleetExists: (organisationId, fleetId) =>
      tx
        .select({ id: sqlite.fleets.id })
        .from(sqlite.fleets)
        .where(
          and(
            eq(sqlite.fleets.organisationId, canonical(organisationId)),
            eq(sqlite.fleets.id, canonical(fleetId)),
          ),
        )
        .pipe(Effect.map(([row]) => Boolean(row))),
    insertFleet: (fields) =>
      tx
        .insert(sqlite.fleets)
        .values({ ...fields, organisationId: canonical(fields.organisationId) })
        .onConflictDoNothing({
          target: [sqlite.fleets.organisationId, sqlite.fleets.slug],
        })
        .returning()
        .pipe(Effect.map(([row]) => row ?? null)),
    updateFleet: (fleetId, version, changes) =>
      tx
        .update(sqlite.fleets)
        .set({ ...changes, updatedAt: sqlite.epochMilliseconds, version: version + 1 })
        .where(eq(sqlite.fleets.id, canonical(fleetId)))
        .returning()
        .pipe(
          Effect.map(([row]) => row ?? null),
          Effect.catchIf(
            (error) => hasConstraint(error, fleetSlugConstraint),
            () => Effect.succeed(null),
          ),
        ),
    loadFleets: (organisationId, rows) => loadFleetReadsSqlite(tx, canonical(organisationId), rows),
    lockShip: (organisationId, shipId) =>
      tx
        .select()
        .from(sqlite.ships)
        .where(
          and(
            eq(sqlite.ships.organisationId, canonical(organisationId)),
            eq(sqlite.ships.id, canonical(shipId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    insertShip: ({ organisationId, fleetId, name, channel }) =>
      tx
        .insert(sqlite.ships)
        .values({
          ...shipNameValues({ name }),
          organisationId: canonical(organisationId),
          fleetId: canonical(fleetId),
          channel,
        })
        .onConflictDoNothing({ target: [sqlite.ships.fleetId, sqlite.ships.nameKey] })
        .returning()
        .pipe(Effect.map(([row]) => row ?? null)),
    updateShip: (organisationId, shipId, version, changes) =>
      tx
        .update(sqlite.ships)
        .set({
          ...shipNameChanges({ name: changes.name }),
          channel: changes.channel,
          version: version + 1,
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(
          and(
            eq(sqlite.ships.organisationId, canonical(organisationId)),
            eq(sqlite.ships.id, canonical(shipId)),
          ),
        )
        .returning()
        .pipe(
          Effect.map(([row]) => row ?? null),
          Effect.catchIf(
            (error) => hasConstraint(error, shipNameConstraint),
            () => Effect.succeed(null),
          ),
        ),
  };
}

export const runFleetWritesSqlite =
  (db: SqliteDatabase): FleetWriteTransaction =>
  (work) =>
    db.transaction((tx) => work(fleetWritesSqlite(tx)));
