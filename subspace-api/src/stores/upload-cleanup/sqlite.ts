import { and, asc, eq, isNull, lt, or } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { epochMilliseconds, uploads } from "../../db/sqlite-schema";
import type { UploadIdentity } from "../chat-uploads/contract";
import { purgeUploadsWith } from "./cleanup";

const scope = ({ id, organisationId }: UploadIdentity) =>
  and(eq(uploads.organisationId, organisationId), eq(uploads.id, id));

const eligible = (expiration: Date, pendingCutoff: Date) =>
  and(
    isNull(uploads.purgedAt),
    or(
      eq(uploads.state, "deleted"),
      lt(uploads.expiresAt, expiration),
      and(eq(uploads.state, "pending"), lt(uploads.createdAt, pendingCutoff)),
    ),
  );

export function purgeUploadsSqlite(db: SqliteDatabase) {
  return purgeUploadsWith({
    eligible: (expiration, pendingCutoff) =>
      db
        .select({ id: uploads.id, organisationId: uploads.organisationId })
        .from(uploads)
        .where(eligible(expiration, pendingCutoff))
        .orderBy(asc(uploads.createdAt))
        .limit(100),
    claim: (row, expiration, pendingCutoff) =>
      db
        .update(uploads)
        .set({ state: "deleted" })
        .where(and(scope(row), eligible(expiration, pendingCutoff)))
        .returning({ id: uploads.id })
        .pipe(Effect.map((claimed) => claimed.length > 0)),
    markPurged: (row) =>
      db
        .update(uploads)
        .set({ purgedAt: epochMilliseconds })
        .where(and(scope(row), isNull(uploads.purgedAt)))
        .pipe(Effect.asVoid),
  });
}
