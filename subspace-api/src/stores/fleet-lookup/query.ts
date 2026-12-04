import { and, eq, or, sql } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { isUuid } from "../../validation";

type Fleets = typeof postgres.fleets | typeof sqlite.fleets;

/** The reference scope and ID-first order on the caller's native fleet table. */
export function fleetReferenceQuery(fleets: Fleets, organisationId: string, reference: string) {
  const idMatch = isUuid(reference) ? eq(fleets.id, reference) : undefined;
  const slugMatch = eq(fleets.slug, reference);
  return {
    scope: and(eq(fleets.organisationId, organisationId), or(idMatch, slugMatch)),
    order: idMatch ? sql`(${idMatch}) desc` : sql`${fleets.id}`,
  };
}

/** The organisation-and-ID scope shared by the existence checks and ship reads. */
export function fleetIdScope(fleets: Fleets, organisationId: string, fleetId: string) {
  return and(eq(fleets.organisationId, organisationId), eq(fleets.id, fleetId));
}

export function fleetExistsQuery(fleets: Fleets, organisationId: string, fleetId: string) {
  return sql`select 1 from ${fleets} where ${fleetIdScope(fleets, organisationId, fleetId)}`;
}
