import { and, asc, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { epochMilliseconds, uploads } from "../../db/sqlite-schema";
import { uploadPurgeEligible, uploadRowFilter } from "../uploads/query";
import { purgeUploadsWith } from "./cleanup";

export function purgeUploadsSqlite(db: SqliteDatabase) {
  return purgeUploadsWith({
    eligible: (expiration, pendingCutoff) =>
      db
        .select({ id: uploads.id, organisationId: uploads.organisationId })
        .from(uploads)
        .where(uploadPurgeEligible(uploads, expiration, pendingCutoff))
        .orderBy(asc(uploads.createdAt))
        .limit(100),
    claim: (row, expiration, pendingCutoff) =>
      db
        .update(uploads)
        .set({ state: "deleted" })
        .where(
          and(
            uploadRowFilter(uploads, row),
            uploadPurgeEligible(uploads, expiration, pendingCutoff),
          ),
        )
        .returning({ id: uploads.id })
        .pipe(Effect.map((claimed) => claimed.length > 0)),
    markPurged: (row) =>
      db
        .update(uploads)
        .set({ purgedAt: epochMilliseconds })
        .where(and(uploadRowFilter(uploads, row), isNull(uploads.purgedAt)))
        .pipe(Effect.asVoid),
  });
}
