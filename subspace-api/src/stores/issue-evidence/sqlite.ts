import { and, eq, getColumns, inArray, isNotNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { uploadWriteLease } from "../../storage";
import * as sqlite from "../../db/sqlite-schema";
import {
  type AppendSqliteIssueActivity,
  type SqliteIssueTransaction,
} from "../issue-activity/sqlite";
import { issueScopeReadsSqlite, issueScopeWritesSqlite } from "../issue-scope/sqlite";
import { deletedUpload, discardPendingUpload } from "../uploads/query";
import type { IssueEvidenceReadStore, IssueEvidenceStore } from "./contract";
import { assembleProjectEvidencePage, type ProjectEvidenceRow } from "./project-page";
import { projectEvidencePage } from "./project-query";
import {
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
    entries: (organisationId, issueId, limit, after, pullRequestUrl) =>
      tx
        .select()
        .from(issueEvidence)
        .where(liveEvidenceFilter(issueEvidence, organisationId, issueId, after, pullRequestUrl))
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
  const reads = sqliteIssueEvidenceReadStore(tx);
  /** Advances the media revision by the screenshots a transition changed, and reads the result. */
  const advance = (organisationId: string, issueId: string, evidenceId: string, count: number) =>
    Effect.gen(function* () {
      const [entry] = count
        ? yield* tx
            .update(issueEvidence)
            .set({ mediaRevision: sql`${issueEvidence.mediaRevision} + ${count}` })
            .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
            .returning()
        : [yield* reads.entry(organisationId, issueId, evidenceId)];
      return { entry: entry!, images: yield* reads.images(organisationId, [evidenceId]) };
    });
  return {
    ...reads,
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
        .select()
        .from(uploads)
        .where(evidenceImageReplayFilter(uploads, ...scope))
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
    changeImages: (organisationId, issueId, evidenceId, { publish, remove }) =>
      Effect.gen(function* () {
        const published = publish?.mediaIds.length
          ? yield* tx
              .update(uploads)
              .set({ state: "ready", evidenceId, writeLeaseUntil: null })
              .where(
                pendingEvidenceImagesFilter(
                  uploads,
                  organisationId,
                  issueId,
                  publish.reservedFor,
                  publish.mediaIds,
                ),
              )
              .returning()
          : [];
        const removed = remove?.length
          ? yield* tx
              .update(uploads)
              .set(deletedUpload(uploads))
              .where(entryImagesFilter(uploads, organisationId, evidenceId, remove))
              .returning({ id: uploads.id })
          : [];
        const snapshot = yield* advance(
          organisationId,
          issueId,
          evidenceId,
          published.length + removed.length,
        );
        return { ...snapshot, published };
      }),
    removeEntry: (organisationId, issueId, evidenceId, change) =>
      Effect.gen(function* () {
        const [removed] = yield* tx
          .update(issueEvidence)
          .set({
            version: change.version,
            removedById: change.removedById,
            removedAt: sqlite.epochMilliseconds,
            updatedAt: sqlite.epochMilliseconds,
          })
          .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
          .returning();
        if (!removed) return undefined;
        const ready = yield* reads.images(organisationId, [evidenceId]);
        yield* tx
          .update(uploads)
          .set(deletedUpload(uploads))
          .where(entryImagesFilter(uploads, organisationId, evidenceId));
        return yield* advance(organisationId, issueId, evidenceId, ready.length);
      }),
  };
}
