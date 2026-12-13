import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { uploads } from "../../schema";
import type { UploadIdentity } from "../chat-uploads/contract";
import {
  claimUploadStatement,
  discardUpload,
  eligibleUploads,
  markUploadPurged,
} from "../uploads/query";
import { purgeUploadsWith, type UploadCleanup } from "./cleanup";

export const uploadCleanupPostgres = (db: Pick<EffectPgDatabase, "execute">): UploadCleanup => ({
  discard: (row, leaseUntil) =>
    db
      .execute<Pick<UploadIdentity, "id">>(discardUpload(uploads, row, leaseUntil), "objects")
      .pipe(Effect.map((rows) => rows.length > 0)),
  acknowledge: (row, expiration) =>
    db.execute(markUploadPurged(uploads, row, expiration, sql`now()`)).pipe(Effect.asVoid),
});

export function purgeUploadsPostgres(db: EffectPgDatabase) {
  return purgeUploadsWith({
    acknowledge: uploadCleanupPostgres(db).acknowledge,
    eligible: (expiration, pendingCutoff) =>
      db.execute<UploadIdentity>(eligibleUploads(uploads, expiration, pendingCutoff), "objects"),
    claim: (row, expiration, pendingCutoff) =>
      db
        .execute<Pick<UploadIdentity, "id">>(
          claimUploadStatement(uploads, row, expiration, pendingCutoff),
          "objects",
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
  });
}
