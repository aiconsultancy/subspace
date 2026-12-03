import type { SqliteDatabase } from "../../db/sqlite";
import type { FleetRow } from "./reads";
import { loadFleetReads, readFleetShips, sqliteRows } from "./queries";

/** Loads ships and agents within the caller's transaction. */
export function loadFleetReadsSqlite(
  db: Pick<SqliteDatabase, "all">,
  organisationId: string,
  rows: readonly FleetRow[],
) {
  return loadFleetReads(sqliteRows(db), organisationId, rows);
}

/** A fleet's ships in the caller's SQLite transaction, or null when it is missing there. */
export function readFleetShipsSqlite(
  db: Pick<SqliteDatabase, "all">,
  organisationId: string,
  fleetId: string,
) {
  return readFleetShips(sqliteRows(db), organisationId, fleetId);
}
