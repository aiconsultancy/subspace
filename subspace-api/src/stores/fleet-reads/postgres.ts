import { and, desc, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { cursorTime, encodeCursor, readCursor } from "../../paging";
import { fleets } from "../../schema";
import { findFleetPostgres } from "../fleet-lookup/postgres";
import type { FleetReadPage, FleetRow } from "./reads";
import { loadFleetReads, postgresRows, readFleetShips } from "./queries";

type PgReader = Pick<EffectPgDatabase, "execute">;

/** Loads the ships and agents of the given fleets, within the organisation, as the old DTO loader did. */
export function loadFleetReadsPostgres(
  db: PgReader,
  organisationId: string,
  rows: readonly FleetRow[],
) {
  return loadFleetReads(postgresRows(db), organisationId, rows);
}

/** One organisation's fleet page and cursor, in the existing repeatable-read read transaction. */
export function findFleetPagePostgres(
  db: EffectPgDatabase,
  organisationId: string,
  limit: number,
  cursor?: string,
) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        const anchor = yield* readCursor(cursor);
        const rows = yield* tx
          .select({
            fleet: fleets,
            cursorTime: cursorTime(fleets.createdAt),
          })
          .from(fleets)
          .where(
            and(
              eq(fleets.organisationId, organisationId),
              anchor
                ? sql`(${fleets.createdAt}, ${fleets.id}) < (${anchor.time}::timestamptz, ${anchor.id}::uuid)`
                : undefined,
            ),
          )
          .orderBy(desc(fleets.createdAt), desc(fleets.id))
          .limit(limit + 1);
        const selected = rows.slice(0, limit);
        const reads = yield* loadFleetReadsPostgres(
          tx,
          organisationId,
          selected.map(({ fleet }) => fleet),
        );
        const last = selected.at(-1);
        return {
          reads,
          nextCursor:
            last && rows.length > limit ? encodeCursor(last.cursorTime, last.fleet.id) : null,
        } satisfies FleetReadPage;
      }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** One fleet with its ships and agents, or null when the reference names none in the organisation. */
export function findFleetReadPostgres(
  db: EffectPgDatabase,
  organisationId: string,
  reference: string,
) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        const [row] = yield* findFleetPostgres(tx, organisationId, reference);
        if (!row) return null;
        const [read] = yield* loadFleetReadsPostgres(tx, organisationId, [row]);
        return read ?? null;
      }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** A fleet's ships in the organisation, or null when the fleet is missing there. */
export function listFleetShipsPostgres(db: PgReader, organisationId: string, fleetId: string) {
  return readFleetShips(postgresRows(db), organisationId, fleetId);
}
