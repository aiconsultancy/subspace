import { sqliteReferenceIds } from "../../db/reference-ids";
import type { SqliteDatabase } from "../../db/sqlite";
import * as tables from "../../db/sqlite-schema";
import { readableIssueIdsSqlite, readableProjectIdsSqlite } from "../initiative-access/sqlite";
import { workReferenceStore } from "./query";

export function sqliteWorkReferenceStore(db: Pick<SqliteDatabase, "all">) {
  return workReferenceStore(
    tables,
    (query) => db.all(query),
    (member, policy) => ({
      projects: readableProjectIdsSqlite(member, policy),
      issues: readableIssueIdsSqlite(member, policy),
    }),
    sqliteReferenceIds,
  );
}
