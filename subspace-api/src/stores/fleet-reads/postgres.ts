import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import type { FleetRow } from "./reads";
import { loadFleetReads, postgresRows, readFleetShips } from "./queries";

/** Loads ships and agents within the caller's transaction. */
export function loadFleetReadsPostgres(
  db: Pick<EffectPgDatabase, "execute">,
  organisationId: string,
  rows: readonly FleetRow[],
) {
  return loadFleetReads(postgresRows(db), organisationId, rows);
}

/** A fleet's ships on the caller's connection, used by provisioning. */
export function listFleetShipsPostgres(
  db: Pick<EffectPgDatabase, "execute">,
  organisationId: string,
  fleetId: string,
) {
  return readFleetShips(postgresRows(db), organisationId, fleetId);
}
