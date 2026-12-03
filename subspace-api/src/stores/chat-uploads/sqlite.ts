import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { uploads } from "../../db/sqlite-schema";
import type { ChatUploadStore, UploadIdentity } from "./contract";
import { uploadRowFilter } from "../uploads/query";

export function markUploadReadySqlite(db: Pick<SqliteDatabase, "update">, row: UploadIdentity) {
  return db
    .update(uploads)
    .set({ state: "ready" })
    .where(and(uploadRowFilter(uploads, row), eq(uploads.state, "pending")))
    .returning()
    .pipe(Effect.map(([ready]) => ready));
}

export function uploadStateSqlite(db: Pick<SqliteDatabase, "select">, row: UploadIdentity) {
  return db
    .select({ state: uploads.state })
    .from(uploads)
    .where(uploadRowFilter(uploads, row))
    .pipe(Effect.map(([found]) => found?.state));
}

export function chatUploadStoreSqlite(
  db: Pick<SqliteDatabase, "insert" | "select" | "update">,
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
    markDeleted: (row) =>
      db
        .update(uploads)
        .set({ state: "deleted" })
        .where(uploadRowFilter(uploads, row))
        .pipe(Effect.asVoid),
    stateOf: (row) => uploadStateSqlite(db, row),
  };
}
