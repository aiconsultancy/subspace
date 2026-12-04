import { Effect } from "effect";
import { fleets } from "../../db/sqlite-schema";
import type { SqliteDatabase } from "../../db/sqlite";
import { fleetExistsQuery, fleetReferenceQuery } from "./query";

export function fleetExistsSqlite(
  db: Pick<SqliteDatabase, "all">,
  organisationId: string,
  fleetId: string,
) {
  return db
    .all(fleetExistsQuery(fleets, organisationId.toLowerCase(), fleetId.toLowerCase()))
    .pipe(Effect.map(([row]) => row !== undefined));
}

/** A database or one of its owning transactions; the lookup starts no transaction itself. */
type SqliteReader = Pick<SqliteDatabase, "select">;

/**
 * Finds one fleet by ID or slug inside its organisation. SQLite stores canonical lower-case UUIDs,
 * so a UUID reference is folded before the ID comparison; a slug stays an exact match. A
 * UUID-shaped reference is matched by ID before slug, and the caller's transaction supplies any
 * write lock it needs.
 */
export function findFleetSqlite(db: SqliteReader, organisationId: string, reference: string) {
  const { scope, order } = fleetReferenceQuery(fleets, organisationId, reference);
  return db.select().from(fleets).where(scope).orderBy(order).limit(1);
}
