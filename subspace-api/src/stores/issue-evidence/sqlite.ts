import { and, eq, getColumns, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { uploadWriteLease } from "../../storage";
import * as sqlite from "../../db/sqlite-schema";
import {
  type AppendSqliteIssueActivity,
  type SqliteIssueTransaction,
} from "../issue-activity/sqlite";
import { issueScopeReadsSqlite, issueScopeWritesSqlite } from "../issue-scope/sqlite";
import { discardPendingUpload } from "../uploads/query";
import type { IssueEvidenceReadStore, IssueEvidenceStore } from "./contract";
import { assembleProjectEvidencePage, type ProjectEvidenceRow } from "./project-page";
import { projectEvidencePage } from "./project-query";
import {
  deletedEvidenceImageKey,
  entryImagesFilter,
  evidenceImagesFilter,
  evidenceImageReplayFilter,
  evidenceReplayFilter,
  evidenceRowScope,
  evidenceUploadKind,
  liveEvidenceFilter,
  newestEvidenceFirst,
  pendingEvidenceImage,
  pendingEvidenceImagesFilter,
  servedEvidenceImageFilter,
  uploadOrder,
} from "./query";

import { evidenceWriteRetryStore } from "./retries";

const { evidenceWriteRetries, issueEvidence, uploads } = sqlite;

/** The evidence reads, inside the caller's read snapshot or write transaction. */
export function sqliteIssueEvidenceReadStore(tx: SqliteIssueTransaction): IssueEvidenceReadStore {
  return {
    ...issueScopeReadsSqlite(tx),
    entries: (organisationId, issueId, limit, after) =>
      tx
        .select()
        .from(issueEvidence)
        .where(liveEvidenceFilter(issueEvidence, organisationId, issueId, after))
        .orderBy(...newestEvidenceFirst(issueEvidence))
        .limit(limit),
    images: (organisationId, evidenceIds) =>
      tx
        .select({
          ...getColumns(uploads),
          idempotencyKey: sql<
            string | null
          >`coalesce(${uploads.idempotencyKey}, ${evidenceWriteRetries.key})`,
        })
        .from(uploads)
        .leftJoin(
          evidenceWriteRetries,
          and(
            eq(evidenceWriteRetries.organisationId, uploads.organisationId),
            eq(evidenceWriteRetries.id, uploads.id),
            isNotNull(evidenceWriteRetries.targetId),
          ),
        )
        .where(evidenceImagesFilter(uploads, organisationId, evidenceIds))
        .orderBy(...uploadOrder(uploads)),
    projectPage: (organisationId, projectId, policy, filters, limit, after) =>
      tx
        .all<ProjectEvidenceRow<number>>(
          projectEvidencePage(
            "sqlite",
            organisationId.toLowerCase(),
            projectId,
            policy,
            filters,
            limit,
            after,
          ),
        )
        .pipe(Effect.map((rows) => assembleProjectEvidencePage(rows, filters.groupBy, limit))),
    projectPreviews: (organisationId, ids) =>
      tx
        .select()
        .from(issueEvidence)
        .where(
          and(eq(issueEvidence.organisationId, organisationId), inArray(issueEvidence.id, ids)),
        )
        .orderBy(...newestEvidenceFirst(issueEvidence)),
    servedImage: (organisationId, mediaId) =>
      tx
        .select()
        .from(uploads)
        .where(servedEvidenceImageFilter(uploads, organisationId, mediaId))
        .pipe(Effect.map(([row]) => row)),
    entry: (organisationId, issueId, evidenceId) =>
      tx
        .select()
        .from(issueEvidence)
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .pipe(Effect.map(([row]) => row)),
  };
}

/** The evidence writes and their activity, inside one SQLite write transaction. */
export function sqliteIssueEvidenceStore(
  tx: SqliteIssueTransaction,
  append: AppendSqliteIssueActivity,
): IssueEvidenceStore {
  return {
    ...sqliteIssueEvidenceReadStore(tx),
    ...issueScopeWritesSqlite(tx, append),
    writeRetries: evidenceWriteRetryStore(evidenceWriteRetries, uploads, (statement) =>
      tx.all(statement),
    ),
    replayEntry: (...scope) =>
      tx
        .select()
        .from(issueEvidence)
        .where(evidenceReplayFilter(issueEvidence, ...scope))
        .pipe(Effect.map(([row]) => row)),
    replayImage: (...scope) =>
      tx
        .select(getColumns(uploads))
        .from(uploads)
        .leftJoin(
          evidenceWriteRetries,
          and(
            eq(evidenceWriteRetries.organisationId, uploads.organisationId),
            eq(evidenceWriteRetries.id, uploads.id),
          ),
        )
        .where(and(evidenceImageReplayFilter(uploads, ...scope), isNull(evidenceWriteRetries.id)))
        .pipe(Effect.map(([row]) => row)),
    insert: (organisationId, issueId, entry) =>
      tx
        .insert(issueEvidence)
        .values({ organisationId, issueId, ...entry })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    update: (organisationId, issueId, evidenceId, change) =>
      tx
        .update(issueEvidence)
        .set({ ...change, updatedAt: sqlite.epochMilliseconds })
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    discardPendingImage: (row) => tx.run(discardPendingUpload(uploads, row)).pipe(Effect.asVoid),
    incrementMediaRevision: (organisationId, issueId, evidenceId, count) =>
      tx
        .update(issueEvidence)
        .set({ mediaRevision: sql`${issueEvidence.mediaRevision} + ${count}` })
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    markRemoved: (organisationId, issueId, evidenceId, change) =>
      tx
        .update(issueEvidence)
        .set({
          version: change.version,
          removedById: change.removedById,
          removedAt: sqlite.epochMilliseconds,
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    activeImages: (organisationId, evidenceId) =>
      tx
        .select({ id: uploads.id, state: uploads.state })
        .from(uploads)
        .where(entryImagesFilter(uploads, organisationId, evidenceId)),
    reserveImages: (organisationId, issueId, evidenceId, images) =>
      tx
        .insert(uploads)
        .values(
          images.map((image): typeof uploads.$inferInsert => ({
            organisationId,
            issueId,
            evidenceId,
            kind: evidenceUploadKind,
            ...image,
            writeLeaseUntil: uploadWriteLease(),
          })),
        )
        .returning(),
    renewImageLease: (row, writeLeaseUntil) =>
      tx
        .update(uploads)
        .set({ writeLeaseUntil })
        .where(pendingEvidenceImage(uploads, row))
        .returning({ id: uploads.id })
        .pipe(Effect.map((rows) => rows.length === 1)),
    publishImages: (organisationId, issueId, reservedFor, evidenceId, mediaIds) =>
      tx
        .update(uploads)
        .set({ state: "ready", evidenceId, writeLeaseUntil: null })
        .where(pendingEvidenceImagesFilter(uploads, organisationId, issueId, reservedFor, mediaIds))
        .returning(),
    deleteImages: (organisationId, evidenceId, mediaIds) =>
      tx
        .update(uploads)
        .set({ state: "deleted", idempotencyKey: deletedEvidenceImageKey(uploads) })
        .where(entryImagesFilter(uploads, organisationId, evidenceId, mediaIds))
        .pipe(Effect.asVoid),
  };
}
