import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { cursorTimeFromDate, encodeCursor, readCursor } from "../../paging";
import { findFleetSqlite } from "../fleet-lookup/sqlite";
import type { FleetReadPage, FleetRow } from "./reads";

type SqliteReader = Pick<SqliteDatabase, "select">;

/** Loads the ships and agents of the given fleets, within the organisation, in the caller's snapshot. */
export function loadFleetReadsSqlite(
  db: SqliteReader,
  organisationId: string,
  rows: readonly FleetRow[],
) {
  return Effect.gen(function* () {
    const ids = rows.map(({ id }) => id);
    if (!ids.length) return [];
    const shipRows = yield* db
      .select()
      .from(sqlite.ships)
      .where(
        and(eq(sqlite.ships.organisationId, organisationId), inArray(sqlite.ships.fleetId, ids)),
      );
    const agents = yield* db
      .select()
      .from(sqlite.users)
      .where(
        and(
          eq(sqlite.users.organisationId, organisationId),
          inArray(sqlite.users.agentFleetId, ids),
        ),
      );
    const shipsByFleet = Map.groupBy(shipRows, ({ fleetId }) => fleetId);
    const agentsByFleet = Map.groupBy(agents, ({ agentFleetId }) => agentFleetId);
    return rows.map((fleet) => ({
      fleet,
      ships: shipsByFleet.get(fleet.id) ?? [],
      agents: agentsByFleet.get(fleet.id) ?? [],
    }));
  });
}

/** One organisation's fleet page and cursor, read in one native snapshot. */
export function findFleetPageSqlite(
  db: SqliteDatabase,
  organisationId: string,
  limit: number,
  cursor?: string,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const anchor = yield* readCursor(cursor);
        const after = anchor
          ? sql`(${sqlite.fleets.createdAt}, ${sqlite.fleets.id}) < (${anchor.timeMs}, ${anchor.id.toLowerCase()})`
          : undefined;
        const rows = yield* tx
          .select()
          .from(sqlite.fleets)
          .where(and(eq(sqlite.fleets.organisationId, organisationId), after))
          .orderBy(desc(sqlite.fleets.createdAt), desc(sqlite.fleets.id))
          .limit(limit + 1);
        const selected = rows.slice(0, limit);
        const reads = yield* loadFleetReadsSqlite(tx, organisationId, selected);
        const last = selected.at(-1);
        return {
          reads,
          nextCursor:
            last && rows.length > limit
              ? encodeCursor(cursorTimeFromDate(last.createdAt), last.id)
              : null,
        } satisfies FleetReadPage;
      }),
    ),
  );
}

/** One fleet with its ships and agents, or null when the reference names none in the organisation. */
export function findFleetReadSqlite(db: SqliteDatabase, organisationId: string, reference: string) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const [row] = yield* findFleetSqlite(tx, organisationId, reference);
        if (!row) return null;
        const [read] = yield* loadFleetReadsSqlite(tx, organisationId, [row]);
        return read ?? null;
      }),
    ),
  );
}

/** A fleet's ships in the caller's SQLite transaction, or null when it is missing there. */
export function readFleetShipsSqlite(db: SqliteReader, organisationId: string, fleetId: string) {
  const fleetKey = fleetId.toLowerCase();
  return Effect.gen(function* () {
    const [fleet] = yield* db
      .select({ id: sqlite.fleets.id })
      .from(sqlite.fleets)
      .where(and(eq(sqlite.fleets.organisationId, organisationId), eq(sqlite.fleets.id, fleetKey)));
    if (!fleet) return null;
    const { ships } = sqlite;
    return yield* db
      .select({
        id: ships.id,
        organisationId: ships.organisationId,
        fleetId: ships.fleetId,
        name: ships.name,
        channel: ships.channel,
        createdAt: ships.createdAt,
        updatedAt: ships.updatedAt,
        version: ships.version,
      })
      .from(ships)
      .where(eq(ships.fleetId, fleetKey));
  });
}

/** A fleet's ships, read in one snapshot. */
export function listFleetShipsSqlite(db: SqliteDatabase, organisationId: string, fleetId: string) {
  return sqliteReadSnapshot(
    db.transaction((tx) => readFleetShipsSqlite(tx, organisationId, fleetId)),
  );
}
