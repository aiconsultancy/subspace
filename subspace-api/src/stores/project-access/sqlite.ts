import type { SqliteDatabase } from "../../db/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import type { ProjectAccess } from "./contract";

/** The initiative checks inside the caller's BEGIN IMMEDIATE transaction, which holds the write lock. */
export function projectAccessSqlite(db: Pick<SqliteDatabase, "select">): ProjectAccess {
  const access = sqliteInitiativeAuthorisation(db);
  return { scopedPolicy: access.scoped, requireProjectWrite: access.requireProjectWrite };
}
