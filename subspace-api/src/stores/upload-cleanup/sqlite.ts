import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { epochMilliseconds, uploads } from "../../db/sqlite-schema";
import type { UploadIdentity } from "../chat-uploads/contract";
import { claimUploadStatement, eligibleUploads, markUploadPurged } from "../uploads/query";
import { purgeUploadsWith } from "./cleanup";

export function purgeUploadsSqlite(db: SqliteDatabase) {
  return purgeUploadsWith({
    eligible: (expiration, pendingCutoff) =>
      db.all<UploadIdentity>(eligibleUploads(uploads, expiration, pendingCutoff)),
    claim: (row, expiration, pendingCutoff) =>
      db
        .all(claimUploadStatement(uploads, row, expiration, pendingCutoff))
        .pipe(Effect.map((claimed) => claimed.length > 0)),
    markPurged: (row) =>
      db.run(markUploadPurged(uploads, row, epochMilliseconds)).pipe(Effect.asVoid),
  });
}
