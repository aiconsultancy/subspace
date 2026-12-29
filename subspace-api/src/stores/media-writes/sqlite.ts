import { Effect } from "effect";
import { uploadWriteLease } from "../../storage";
import type { SqliteDatabase } from "../../db/sqlite";
import { uploads } from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { markUploadReadySqlite } from "../chat-uploads/sqlite";
import { mediaRemovalSqlite } from "../issue-media/sqlite";
import { readableIssueSqlite, readableProjectSqlite } from "../media-reads/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { uploadCleanupSqlite } from "../upload-cleanup/sqlite";
import { originalAttachment, setUploadState, uploadRowFilter } from "../uploads/query";
import type { MediaWriteOps, MediaWriteStore } from "./contract";
import {
  publishIssueMedia,
  removeIssueMedia,
  reserveIssueMedia,
  restoreIssueMedia,
} from "./policy";
import { publishProjectMedia, removeProjectMedia, reserveProjectMedia } from "./project-policy";

// The write transaction's BEGIN IMMEDIATE already holds the write lock, so the upload needs no row lock.
export function mediaWriteOpsSqlite(
  db: Pick<SqliteDatabase, "select" | "insert" | "update" | "run">,
): MediaWriteOps {
  return {
    lockIssues: () => Effect.void,
    readableIssue: (member, reference) => readableIssueSqlite(db, member, reference),
    readableProject: (member, reference) => readableProjectSqlite(db, member, reference),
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
        .values({ ...upload, writeLeaseUntil: uploadWriteLease() })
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
    setState: (scope, state) => db.run(setUploadState(uploads, scope, state)).pipe(Effect.asVoid),
    removal: (issue, ids) => mediaRemovalSqlite(db, issue, ids),
    audit: (member, fields) => recordAuditSqlite(db, member, fields).pipe(Effect.asVoid),
  };
}

export function mediaWriteStoreSqlite(db: SqliteDatabase): MediaWriteStore {
  return {
    reserve: (member, reference, kind, file, reuseOriginal, projectAttachmentId) =>
      db.transaction((tx) =>
        reserveIssueMedia(
          mediaWriteOpsSqlite(tx),
          member,
          reference,
          kind,
          file,
          reuseOriginal,
          projectAttachmentId,
        ),
      ),
    reserveProject: (member, reference, file, reuseOriginal) =>
      db.transaction((tx) =>
        reserveProjectMedia(mediaWriteOpsSqlite(tx), member, reference, file, reuseOriginal),
      ),
    publish: (member, row, projectAttachmentId) =>
      db.transaction((tx) =>
        publishIssueMedia(mediaWriteOpsSqlite(tx), member, row, projectAttachmentId),
      ),
    publishProject: (member, row) =>
      db.transaction((tx) => publishProjectMedia(mediaWriteOpsSqlite(tx), member, row)),
    cleanup: uploadCleanupSqlite(db),
    remove: (member, id, kind, recoverable) =>
      db.transaction((tx) =>
        removeIssueMedia(mediaWriteOpsSqlite(tx), member, id, kind, recoverable),
      ),
    removeProject: (member, id, reference) =>
      db.transaction((tx) => removeProjectMedia(mediaWriteOpsSqlite(tx), member, id, reference)),
    restore: (member, reference, id) =>
      db.transaction((tx) => restoreIssueMedia(mediaWriteOpsSqlite(tx), member, reference, id)),
  };
}
