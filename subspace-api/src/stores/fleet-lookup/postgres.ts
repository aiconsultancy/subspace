import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { fleets } from "../../schema";
import { fleetReferenceQuery } from "./query";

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
