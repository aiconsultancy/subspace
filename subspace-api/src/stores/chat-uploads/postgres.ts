import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { uploads } from "../../schema";
import type { ChatUploadStore, UploadIdentity } from "./contract";
import { uploadRowFilter } from "../uploads/query";

export function markUploadReadyPostgres(db: Pick<EffectPgDatabase, "update">, row: UploadIdentity) {
  return db
    .update(uploads)
    .set({ state: "ready" })
    .where(and(uploadRowFilter(uploads, row), eq(uploads.state, "pending")))
    .returning()
    .pipe(Effect.map(([ready]) => ready));
}

export function uploadStatePostgres(db: Pick<EffectPgDatabase, "select">, row: UploadIdentity) {
  return db
    .select({ state: uploads.state })
    .from(uploads)
    .where(uploadRowFilter(uploads, row))
    .pipe(Effect.map(([found]) => found?.state));
}

export function chatUploadStorePostgres(db: EffectPgDatabase): ChatUploadStore {
  return {
    reserve: (input) =>
      db
        .insert(uploads)
        .values({ ...input, kind: "chat" })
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
            eq(uploads.clientId, id),
            kind ? eq(uploads.kind, kind) : undefined,
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    markReady: (row) => markUploadReadyPostgres(db, row),
    markDeleted: (row) =>
      db
        .update(uploads)
        .set({ state: "deleted" })
        .where(uploadRowFilter(uploads, row))
        .pipe(Effect.asVoid),
    stateOf: (row) => uploadStatePostgres(db, row),
  };
}
