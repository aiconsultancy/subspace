import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { fleets } from "../../schema";
import { fleetExistsQuery, fleetReferenceQuery } from "./query";

export function fleetExistsPostgres(db: EffectPgDatabase, organisationId: string, fleetId: string) {
  return db
    .execute(fleetExistsQuery(fleets, organisationId, fleetId), "objects")
    .pipe(Effect.map(([row]) => row !== undefined));
}

/**
 * Finds one fleet by ID or slug inside its organisation. A UUID-shaped reference is matched by ID
 * before slug, and an optional row lock keeps the existing `FOR UPDATE` behaviour for writers.
 */
export function findFleetPostgres(
  db: EffectPgDatabase,
  organisationId: string,
  reference: string,
  lock = false,
) {
  const { scope, order } = fleetReferenceQuery(fleets, organisationId, reference);
  const query = db.select().from(fleets).where(scope).orderBy(order).limit(1);
  return lock ? query.for("update") : query;
}
