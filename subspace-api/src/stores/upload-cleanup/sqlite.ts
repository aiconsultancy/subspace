import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { epochMilliseconds, uploads } from "../../db/sqlite-schema";
import type { UploadIdentity } from "../chat-uploads/contract";
import {
  claimUploadStatement,
  discardUpload,
  eligibleUploads,
  markUploadPurged,
} from "../uploads/query";
import { purgeUploadsWith, type UploadCleanup } from "./cleanup";

export const uploadCleanupSqlite = (db: Pick<SqliteDatabase, "all" | "run">): UploadCleanup => ({
  discard: (row, leaseUntil) =>
    db
      .all<Pick<UploadIdentity, "id">>(discardUpload(uploads, row, leaseUntil))
      .pipe(Effect.map((rows) => rows.length > 0)),
  acknowledge: (row, expiration) =>
    db.run(markUploadPurged(uploads, row, expiration, epochMilliseconds)).pipe(Effect.asVoid),
});

export function purgeUploadsSqlite(db: SqliteDatabase) {
  return purgeUploadsWith({
    acknowledge: uploadCleanupSqlite(db).acknowledge,
    eligible: (expiration, pendingCutoff) =>
      db.all<UploadIdentity>(eligibleUploads(uploads, expiration, pendingCutoff)),
    claim: (row, expiration, pendingCutoff) =>
      db
        .all<Pick<UploadIdentity, "id">>(
          claimUploadStatement(uploads, row, expiration, pendingCutoff),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
  });
}
