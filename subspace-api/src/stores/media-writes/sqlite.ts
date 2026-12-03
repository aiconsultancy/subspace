import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { uploads } from "../../db/sqlite-schema";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { markUploadReadySqlite, uploadStateSqlite } from "../chat-uploads/sqlite";
import { mediaRemovalSqlite } from "../issue-media/sqlite";
import { readableIssueSqlite } from "../media-reads/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { originalAttachment, pendingUpload, uploadRowFilter } from "../uploads/query";
import type { MediaWriteOps, MediaWriteStore } from "./contract";
import {
  publishIssueMedia,
  removeIssueMedia,
  reserveIssueMedia,
  restoreIssueMedia,
} from "./policy";

// The write transaction's BEGIN IMMEDIATE already holds the write lock, so the upload needs no row lock.
function mediaWriteOpsSqlite(
  db: Pick<SqliteDatabase, "select" | "insert" | "update">,
): MediaWriteOps {
  return {
    lockIssues: () => Effect.void,
    readableIssue: (member, reference) => readableIssueSqlite(db, member, reference),
    projectByReference: (organisationId, reference) =>
      lookupProjectSqlite(db, organisationId, reference),
    requireProjectWrite: (member, project) =>
      sqliteInitiativeAuthorisation(db).requireProjectWrite(member, project).pipe(Effect.asVoid),
    lockUpload: (scope) =>
      db
        .select()
        .from(uploads)
        .where(uploadRowFilter(uploads, scope))
        .pipe(Effect.map(([row]) => row)),
    insertPending: (upload) =>
      db
        .insert(uploads)
        .values(upload)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    findOriginal: (upload) => {
      const { where, order } = originalAttachment(uploads, upload);
      return db
        .select()
        .from(uploads)
        .where(where)
        .orderBy(...order)
        .limit(1)
        .pipe(Effect.map(([row]) => row));
    },
    markReady: (row) => markUploadReadySqlite(db, row),
    setState: (scope, state) =>
      db.update(uploads).set({ state }).where(uploadRowFilter(uploads, scope)).pipe(Effect.asVoid),
    removal: (issue, ids) => mediaRemovalSqlite(db, issue, ids),
  };
}

export function mediaWriteStoreSqlite(db: SqliteDatabase): MediaWriteStore {
  return {
    reserve: (member, reference, kind, file, reuseOriginal) =>
      db.transaction((tx) =>
        reserveIssueMedia(mediaWriteOpsSqlite(tx), member, reference, kind, file, reuseOriginal),
      ),
    publish: (member, row) =>
      db.transaction((tx) => publishIssueMedia(mediaWriteOpsSqlite(tx), member, row)),
    stateOf: (row) => uploadStateSqlite(db, row),
    discardPending: (row) =>
      db
        .update(uploads)
        .set({ state: "deleted" })
        .where(pendingUpload(uploads, row))
        .pipe(Effect.asVoid),
    remove: (member, id, kind, recoverable) =>
      db.transaction((tx) =>
        removeIssueMedia(mediaWriteOpsSqlite(tx), member, id, kind, recoverable),
      ),
    restore: (member, reference, id) =>
      db.transaction((tx) => restoreIssueMedia(mediaWriteOpsSqlite(tx), member, reference, id)),
  };
}
