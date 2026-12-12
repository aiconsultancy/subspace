import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { uploads } from "../../schema";
import { uploadWriteLease } from "../../storage";
import type { ChatUploadStore, UploadIdentity, UploadState } from "./contract";
import { setUploadState, uploadRowFilter, uploadStateQuery } from "../uploads/query";
import { uploadCleanupPostgres } from "../upload-cleanup/postgres";

export function markUploadReadyPostgres(db: Pick<EffectPgDatabase, "update">, row: UploadIdentity) {
  return db
    .update(uploads)
    .set({ state: "ready", writeLeaseUntil: null })
    .where(and(uploadRowFilter(uploads, row), eq(uploads.state, "pending")))
    .returning()
    .pipe(Effect.map(([ready]) => ready));
}

export function uploadStatePostgres(db: Pick<EffectPgDatabase, "execute">, row: UploadIdentity) {
  return db
    .execute<{ state: UploadState }>(uploadStateQuery(uploads, row), "objects")
    .pipe(Effect.map(([found]) => found?.state));
}

export function chatUploadStorePostgres(db: EffectPgDatabase): ChatUploadStore {
  return {
    reserve: (input) =>
      db
        .insert(uploads)
        .values({ ...input, kind: "chat", writeLeaseUntil: uploadWriteLease() })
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
    markDeleted: (row) => db.execute(setUploadState(uploads, row, "deleted")).pipe(Effect.asVoid),
    cleanup: uploadCleanupPostgres(db),
    stateOf: (row) => uploadStatePostgres(db, row),
  };
}
