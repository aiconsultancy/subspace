import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { uploads } from "../../db/sqlite-schema";
import { uploadWriteLease } from "../../storage";
import type { ChatUploadStore, UploadIdentity, UploadState } from "./contract";
import { setUploadState, uploadRowFilter, uploadStateQuery } from "../uploads/query";
import { uploadCleanupSqlite } from "../upload-cleanup/sqlite";

export function markUploadReadySqlite(db: Pick<SqliteDatabase, "update">, row: UploadIdentity) {
  return db
    .update(uploads)
    .set({ state: "ready", writeLeaseUntil: null })
    .where(and(uploadRowFilter(uploads, row), eq(uploads.state, "pending")))
    .returning()
    .pipe(Effect.map(([ready]) => ready));
}

export function uploadStateSqlite(db: Pick<SqliteDatabase, "all">, row: UploadIdentity) {
  return db
    .all<{ state: UploadState }>(uploadStateQuery(uploads, row))
    .pipe(Effect.map(([found]) => found?.state));
}

export function chatUploadStoreSqlite(
  db: Pick<SqliteDatabase, "insert" | "select" | "update" | "all" | "run">,
): ChatUploadStore {
  return {
    reserve: (input) =>
      db
        .insert(uploads)
        .values({
          ...input,
          clientId: input.clientId.toLowerCase(),
          sourceIssueId: input.sourceIssueId?.toLowerCase() ?? null,
          kind: "chat",
          writeLeaseUntil: uploadWriteLease(),
        })
        .onConflictDoNothing({ target: [uploads.organisationId, uploads.clientId] })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    findByClientId: (organisationId, id, kind) =>
      db
        .select()
        .from(uploads)
        .where(
          and(
            eq(uploads.organisationId, organisationId),
            eq(uploads.clientId, id.toLowerCase()),
            kind ? eq(uploads.kind, kind) : undefined,
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    markReady: (row) => markUploadReadySqlite(db, row),
    markDeleted: (row) => db.run(setUploadState(uploads, row, "deleted")).pipe(Effect.asVoid),
    cleanup: uploadCleanupSqlite(db),
    stateOf: (row) => uploadStateSqlite(db, row),
  };
}
