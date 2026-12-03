import { and, eq, or, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { fleets } from "../../schema";
import { isUuid } from "../../validation";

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
  const id = isUuid(reference) ? reference : undefined;
  const scope = and(
    eq(fleets.organisationId, organisationId),
    id ? or(eq(fleets.id, id), eq(fleets.slug, reference)) : eq(fleets.slug, reference),
  );
  const query = db
    .select()
    .from(fleets)
    .where(scope)
    .orderBy(id ? sql`(${fleets.id} = ${id}) desc` : fleets.id)
    .limit(1);
  return lock ? query.for("update") : query;
}
