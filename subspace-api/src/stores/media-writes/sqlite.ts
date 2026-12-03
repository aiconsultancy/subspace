import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { uploads } from "../../db/sqlite-schema";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { markUploadReadySqlite, uploadStateSqlite } from "../chat-uploads/sqlite";
import { mediaRemovalSqlite } from "../issue-media/sqlite";
import { readableIssueSqlite } from "../media-reads/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { MediaWriteOps, MediaWriteStore, UploadScope } from "./contract";
import {
  publishIssueMedia,
  removeIssueMedia,
  reserveIssueMedia,
  restoreIssueMedia,
} from "./policy";

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const uploadFilter = ({ organisationId, id, kind, issueId }: UploadScope) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.id, id.toLowerCase()),
    eq(uploads.kind, kind),
    issueId ? eq(uploads.issueId, issueId) : undefined,
  );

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
        .where(uploadFilter(scope))
        .pipe(Effect.map(([row]) => row)),
    insertPending: (upload) =>
      db
        .insert(uploads)
        .values(upload)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    markReady: (row) => markUploadReadySqlite(db, row),
    setState: (scope, state) =>
      db.update(uploads).set({ state }).where(uploadFilter(scope)).pipe(Effect.asVoid),
    removal: (issue, ids) => mediaRemovalSqlite(db, issue, ids),
  };
}

export function mediaWriteStoreSqlite(db: SqliteDatabase): MediaWriteStore {
  return {
    reserve: (member, reference, kind, file) =>
      db.transaction((tx) =>
        reserveIssueMedia(mediaWriteOpsSqlite(tx), member, reference, kind, file),
      ),
    publish: (member, row) =>
      db.transaction((tx) => publishIssueMedia(mediaWriteOpsSqlite(tx), member, row)),
    stateOf: (row) => uploadStateSqlite(db, row),
    remove: (member, id, kind, recoverable) =>
      db.transaction((tx) =>
        removeIssueMedia(mediaWriteOpsSqlite(tx), member, id, kind, recoverable),
      ),
    restore: (member, reference, id) =>
      db.transaction((tx) => restoreIssueMedia(mediaWriteOpsSqlite(tx), member, reference, id)),
  };
}
