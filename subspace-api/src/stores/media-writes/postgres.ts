import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { requireProjectWrite } from "../../initiative-policy";
import { mediaRemoval } from "../../issue-media";
import { lockInitiativeWrites } from "../../organisation-lock";
import { uploads } from "../../schema";
import { markUploadReadyPostgres, uploadStatePostgres } from "../chat-uploads/postgres";
import { readableIssuePostgres } from "../media-reads/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { MediaWriteOps, MediaWriteStore, UploadScope } from "./contract";
import {
  publishIssueMedia,
  removeIssueMedia,
  reserveIssueMedia,
  restoreIssueMedia,
} from "./policy";

const uploadFilter = ({ organisationId, id, kind, issueId }: UploadScope) =>
  and(
    eq(uploads.organisationId, organisationId),
    issueId ? eq(uploads.issueId, issueId) : undefined,
    eq(uploads.id, id),
    eq(uploads.kind, kind),
  );

function mediaWriteOpsPostgres(db: EffectPgDatabase): MediaWriteOps {
  return {
    lockIssues: (organisationId) => lockInitiativeWrites(db, organisationId).pipe(Effect.asVoid),
    readableIssue: (member, reference) => readableIssuePostgres(db, member, reference),
    projectByReference: (organisationId, reference) =>
      lookupProjectPostgres(db, organisationId, reference),
    requireProjectWrite: (member, project) =>
      requireProjectWrite(db, member, project).pipe(Effect.asVoid),
    lockUpload: (scope) =>
      db
        .select()
        .from(uploads)
        .where(uploadFilter(scope))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    insertPending: (upload) =>
      db
        .insert(uploads)
        .values(upload)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    markReady: (row) => markUploadReadyPostgres(db, row),
    setState: (scope, state) =>
      db.update(uploads).set({ state }).where(uploadFilter(scope)).pipe(Effect.asVoid),
    removal: (issue, ids) => mediaRemoval(db, issue, ids),
  };
}

export function mediaWriteStorePostgres(db: EffectPgDatabase): MediaWriteStore {
  return {
    reserve: (member, reference, kind, file) =>
      db.transaction((tx) =>
        reserveIssueMedia(mediaWriteOpsPostgres(tx), member, reference, kind, file),
      ),
    publish: (member, row) =>
      db.transaction((tx) => publishIssueMedia(mediaWriteOpsPostgres(tx), member, row)),
    stateOf: (row) => uploadStatePostgres(db, row),
    remove: (member, id, kind, recoverable) =>
      db.transaction((tx) =>
        removeIssueMedia(mediaWriteOpsPostgres(tx), member, id, kind, recoverable),
      ),
    restore: (member, reference, id) =>
      db.transaction((tx) => restoreIssueMedia(mediaWriteOpsPostgres(tx), member, reference, id)),
  };
}
