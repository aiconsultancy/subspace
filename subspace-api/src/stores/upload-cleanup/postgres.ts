import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { uploads } from "../../schema";
import type { UploadIdentity } from "../chat-uploads/contract";
import { claimUploadStatement, eligibleUploads, markUploadPurged } from "../uploads/query";
import { purgeUploadsWith } from "./cleanup";

export function purgeUploadsPostgres(db: EffectPgDatabase) {
  return purgeUploadsWith({
    eligible: (expiration, pendingCutoff) =>
      db.execute<UploadIdentity>(eligibleUploads(uploads, expiration, pendingCutoff), "objects"),
    claim: (row, expiration, pendingCutoff) =>
      db
        .execute(claimUploadStatement(uploads, row, expiration, pendingCutoff), "objects")
        .pipe(Effect.map((claimed) => claimed.length > 0)),
    markPurged: (row) => db.execute(markUploadPurged(uploads, row, sql`now()`)).pipe(Effect.asVoid),
  });
}
