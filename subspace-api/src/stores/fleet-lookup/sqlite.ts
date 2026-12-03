import { and, eq, or, sql } from "drizzle-orm";
import { fleets } from "../../db/sqlite-schema";
import type { SqliteDatabase } from "../../db/sqlite";
import { isUuid } from "../../validation";

/** A database or one of its owning transactions; the lookup starts no transaction itself. */
type SqliteReader = Pick<SqliteDatabase, "select">;

/**
 * Finds one fleet by ID or slug inside its organisation. SQLite stores canonical lower-case UUIDs,
 * so a UUID reference is folded before the ID comparison; a slug stays an exact match. A
 * UUID-shaped reference is matched by ID before slug, and the caller's transaction supplies any
 * write lock it needs.
 */
export function findFleetSqlite(db: SqliteReader, organisationId: string, reference: string) {
  const id = isUuid(reference) ? reference.toLowerCase() : undefined;
  const scope = and(
    eq(fleets.organisationId, organisationId),
    id ? or(eq(fleets.id, id), eq(fleets.slug, reference)) : eq(fleets.slug, reference),
  );
  return db
    .select()
    .from(fleets)
    .where(scope)
    .orderBy(id ? sql`(${fleets.id} = ${id}) desc` : fleets.id)
    .limit(1);
}
