import { and, asc, isNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { uploads } from "../../schema";
import { uploadPurgeEligible, uploadRowFilter } from "../uploads/query";
import { purgeUploadsWith } from "./cleanup";

export function purgeUploadsPostgres(db: EffectPgDatabase) {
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
        .set({ purgedAt: sql`now()` })
        .where(and(uploadRowFilter(uploads, row), isNull(uploads.purgedAt)))
        .pipe(Effect.asVoid),
  });
}
