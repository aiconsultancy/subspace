import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { shipNameValues } from "../../db/sqlite-ship-name";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/** Inserts then reads the named ship inside the caller's BEGIN IMMEDIATE transaction. */
export function placeShipSqlite(tx: SqliteTransaction) {
  return (organisationId: string, fleetId: string, name: string) =>
    Effect.gen(function* () {
      const values = { ...shipNameValues({ name }), organisationId, fleetId };
      yield* tx
        .insert(sqlite.ships)
        .values(values)
        .onConflictDoNothing({ target: [sqlite.ships.fleetId, sqlite.ships.nameKey] });
      const [ship] = yield* tx
        .select()
        .from(sqlite.ships)
        .where(
          and(eq(sqlite.ships.fleetId, values.fleetId), eq(sqlite.ships.nameKey, values.nameKey)),
        );
      return ship;
    });
}
