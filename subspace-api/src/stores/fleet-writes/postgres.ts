import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { hasConstraint } from "../../fleets";
import { lockOrganisation } from "../../organisation-lock";
import { fleets, ships } from "../../schema";
import { publishAccessChangedPostgres } from "../../updates/access-change";
import { findFleetPostgres, fleetExistsPostgres } from "../fleet-lookup/postgres";
import { loadFleetReads, postgresRows } from "../fleet-reads/queries";
import type { FleetWriteStore, FleetWriteTransaction } from "./contract";

/** The PostgreSQL fleet and ship statements. The caller's transaction supplies the locks. */
export function fleetWritesPostgres(tx: EffectPgDatabase): FleetWriteStore {
  return {
    lockOrganisation: (organisationId) => Effect.asVoid(lockOrganisation(tx, organisationId)),
    findFleet: (organisationId, reference, lock) =>
      findFleetPostgres(tx, organisationId, reference, lock).pipe(Effect.map(([row]) => row)),
    fleetExists: (organisationId, fleetId) => fleetExistsPostgres(tx, organisationId, fleetId),
    insertFleet: (fields) =>
      tx
        .insert(fleets)
        .values(fields)
        .onConflictDoNothing({ target: [fleets.organisationId, fleets.slug] })
        .returning()
        .pipe(Effect.map(([row]) => row ?? null)),
    updateFleet: (fleetId, version, changes) =>
      tx
        .update(fleets)
        .set({ ...changes, updatedAt: sql`now()`, version: version + 1 })
        .where(eq(fleets.id, fleetId))
        .returning()
        .pipe(
          Effect.map(([row]) => row ?? null),
          Effect.catchIf(
            (error) => hasConstraint(error, "fleets_organisation_slug"),
            () => Effect.succeed(null),
          ),
        ),
    accessChanged: (organisationId) => publishAccessChangedPostgres(tx, organisationId),
    loadFleets: (organisationId, rows) => loadFleetReads(postgresRows(tx), organisationId, rows),
    lockShip: (organisationId, shipId) =>
      tx
        .select()
        .from(ships)
        .where(and(eq(ships.organisationId, organisationId), eq(ships.id, shipId)))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    insertShip: ({ organisationId, fleetId, name, channel }) =>
      tx
        .insert(ships)
        .values({ organisationId, fleetId, name, channel })
        .onConflictDoNothing()
        .returning()
        .pipe(Effect.map(([row]) => row ?? null)),
    updateShip: (organisationId, shipId, version, changes) =>
      tx
        .update(ships)
        .set({
          name: changes.name,
          channel: changes.channel,
          version: version + 1,
          updatedAt: sql`now()`,
        })
        .where(and(eq(ships.organisationId, organisationId), eq(ships.id, shipId)))
        .returning()
        .pipe(
          Effect.map(([row]) => row ?? null),
          Effect.catchIf(
            (error) => hasConstraint(error, "ships_fleet_name"),
            () => Effect.succeed(null),
          ),
        ),
  };
}

export const runFleetWritesPostgres =
  (db: EffectPgDatabase): FleetWriteTransaction =>
  (work) =>
    db.transaction((tx) => work(fleetWritesPostgres(tx)));
