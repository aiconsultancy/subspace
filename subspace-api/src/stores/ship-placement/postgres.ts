import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { ships } from "../../schema";

/** Inserts then locks the named ship on the caller's transaction. */
export function placeShipPostgres(tx: EffectPgDatabase) {
  return (organisationId: string, fleetId: string, name: string) =>
    Effect.gen(function* () {
      yield* tx.insert(ships).values({ organisationId, fleetId, name }).onConflictDoNothing();
      const [ship] = yield* tx
        .select()
        .from(ships)
        .where(and(eq(ships.fleetId, fleetId), sql`lower(${ships.name}) = lower(${name})`))
        .for("share");
      return ship;
    });
}
