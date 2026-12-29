import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { uploadWriteLease } from "../../storage";
import { requireProjectWrite } from "../../initiative-policy";
import { mediaRemoval } from "../../issue-media";
import { lockInitiativeWrites } from "../../organisation-lock";
import { uploads } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { markUploadReadyPostgres } from "../chat-uploads/postgres";
import { readableIssuePostgres, readableProjectPostgres } from "../media-reads/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { uploadCleanupPostgres } from "../upload-cleanup/postgres";
import { originalAttachment, setUploadState, uploadRowFilter } from "../uploads/query";
import type { MediaWriteOps, MediaWriteStore } from "./contract";
import {
  publishIssueMedia,
  removeIssueMedia,
  reserveIssueMedia,
  restoreIssueMedia,
} from "./policy";
import { publishProjectMedia, removeProjectMedia, reserveProjectMedia } from "./project-policy";

export function mediaWriteOpsPostgres(db: EffectPgDatabase): MediaWriteOps {
  return {
    lockIssues: (organisationId) => lockInitiativeWrites(db, organisationId).pipe(Effect.asVoid),
    readableIssue: (member, reference) => readableIssuePostgres(db, member, reference),
    readableProject: (member, reference) => readableProjectPostgres(db, member, reference),
    projectByReference: (organisationId, reference) =>
      lookupProjectPostgres(db, organisationId, reference),
    requireProjectWrite: (member, project) =>
      requireProjectWrite(db, member, project).pipe(Effect.asVoid),
    lockUpload: (scope) =>
      db
        .select()
        .from(uploads)
        .where(uploadRowFilter(uploads, scope))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    insertPending: (upload) =>
      db
        .insert(uploads)
        .values({ ...upload, writeLeaseUntil: uploadWriteLease() })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    findOriginal: (upload) => {
      const { where, order } = originalAttachment(uploads, upload);
      return db
        .select()
        .from(uploads)
        .where(where)
        .orderBy(...order)
        .limit(1)
        .pipe(Effect.map(([row]) => row));
    },
    markReady: (row) => markUploadReadyPostgres(db, row),
    setState: (scope, state) =>
      db.execute(setUploadState(uploads, scope, state)).pipe(Effect.asVoid),
    removal: (issue, ids) => mediaRemoval(db, issue, ids),
    audit: (member, fields) => recordAuditPostgres(db, member, fields).pipe(Effect.asVoid),
  };
}

export function mediaWriteStorePostgres(db: EffectPgDatabase): MediaWriteStore {
  return {
    reserve: (member, reference, kind, file, reuseOriginal, projectAttachmentId) =>
      db.transaction((tx) =>
        reserveIssueMedia(
          mediaWriteOpsPostgres(tx),
          member,
          reference,
          kind,
          file,
          reuseOriginal,
          projectAttachmentId,
        ),
      ),
    reserveProject: (member, reference, file, reuseOriginal) =>
      db.transaction((tx) =>
        reserveProjectMedia(mediaWriteOpsPostgres(tx), member, reference, file, reuseOriginal),
      ),
    publish: (member, row, projectAttachmentId) =>
      db.transaction((tx) =>
        publishIssueMedia(mediaWriteOpsPostgres(tx), member, row, projectAttachmentId),
      ),
    publishProject: (member, row) =>
      db.transaction((tx) => publishProjectMedia(mediaWriteOpsPostgres(tx), member, row)),
    cleanup: uploadCleanupPostgres(db),
    remove: (member, id, kind, recoverable) =>
      db.transaction((tx) =>
        removeIssueMedia(mediaWriteOpsPostgres(tx), member, id, kind, recoverable),
      ),
    removeProject: (member, id, reference) =>
      db.transaction((tx) => removeProjectMedia(mediaWriteOpsPostgres(tx), member, id, reference)),
    restore: (member, reference, id) =>
      db.transaction((tx) => restoreIssueMedia(mediaWriteOpsPostgres(tx), member, reference, id)),
  };
}
