import { and, eq, getColumns, inArray, isNotNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { uploadWriteLease } from "../../storage";
import { type Database } from "../../db";
import { evidenceWriteRetries, issueEvidence, uploads } from "../../schema";
import { issueScopeReadsPostgres, issueScopeWritesPostgres } from "../issue-scope/postgres";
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

type Db = (typeof Database)["Service"];

/** The evidence reads, on the connection or transaction the caller holds. */
export function postgresIssueEvidenceReadStore(db: Db): IssueEvidenceReadStore {
  return {
    ...issueScopeReadsPostgres(db),
    entries: (organisationId, issueId, limit, after, pullRequestUrl) =>
      db
        .select()
        .from(issueEvidence)
        .where(liveEvidenceFilter(issueEvidence, organisationId, issueId, after, pullRequestUrl))
        .orderBy(...newestEvidenceFirst(issueEvidence))
        .limit(limit),
    images: (organisationId, evidenceIds) =>
      db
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
      db
        .execute<ProjectEvidenceRow>(
          projectEvidencePage("postgres", organisationId, projectId, policy, filters, limit, after),
          "objects",
        )
        .pipe(Effect.map((rows) => assembleProjectEvidencePage(rows, filters.groupBy, limit))),
    projectPreviews: (organisationId, ids) =>
      db
        .select()
        .from(issueEvidence)
        .where(
          and(eq(issueEvidence.organisationId, organisationId), inArray(issueEvidence.id, ids)),
        )
        .orderBy(...newestEvidenceFirst(issueEvidence)),
    servedImage: (organisationId, mediaId) =>
      db
        .select()
        .from(uploads)
        .where(servedEvidenceImageFilter(uploads, organisationId, mediaId))
        .pipe(Effect.map(([row]) => row)),
    entry: (organisationId, issueId, evidenceId) =>
      db
        .select()
        .from(issueEvidence)
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .pipe(Effect.map(([row]) => row)),
  };
}

/** The PostgreSQL evidence statements. The caller's transaction supplies the locks and its snapshot. */
export function postgresIssueEvidenceStore(db: Db): IssueEvidenceStore {
  const reads = postgresIssueEvidenceReadStore(db);
  /** Advances the media revision by the screenshots a transition changed, and reads the result. */
  const advance = (organisationId: string, issueId: string, evidenceId: string, count: number) =>
    Effect.gen(function* () {
      const [entry] = count
        ? yield* db
            .update(issueEvidence)
            .set({ mediaRevision: sql`${issueEvidence.mediaRevision} + ${count}` })
            .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
            .returning()
        : [yield* reads.entry(organisationId, issueId, evidenceId)];
      return { entry: entry!, images: yield* reads.images(organisationId, [evidenceId]) };
    });
  return {
    ...reads,
    ...issueScopeWritesPostgres(db),
    writeRetries: evidenceWriteRetryStore(evidenceWriteRetries, uploads, (statement) =>
      db.execute(statement, "objects"),
    ),
    replayEntry: (...scope) =>
      db
        .select()
        .from(issueEvidence)
        .where(evidenceReplayFilter(issueEvidence, ...scope))
        .pipe(Effect.map(([row]) => row)),
    replayImage: (...scope) =>
      db
        .select()
        .from(uploads)
        .where(evidenceImageReplayFilter(uploads, ...scope))
        .pipe(Effect.map(([row]) => row)),
    insert: (organisationId, issueId, entry) =>
      db
        .insert(issueEvidence)
        .values({ organisationId, issueId, ...entry })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    update: (organisationId, issueId, evidenceId, change) =>
      db
        .update(issueEvidence)
        .set({ ...change, updatedAt: sql`now()` })
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    discardPendingImage: (row) =>
      db.execute(discardPendingUpload(uploads, row)).pipe(Effect.asVoid),
    activeImages: (organisationId, evidenceId) =>
      db
        .select({ id: uploads.id, state: uploads.state })
        .from(uploads)
        .where(entryImagesFilter(uploads, organisationId, evidenceId)),
    reserveImages: (organisationId, issueId, evidenceId, images) =>
      db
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
      db
        .update(uploads)
        .set({ writeLeaseUntil })
        .where(pendingEvidenceImage(uploads, row))
        .returning({ id: uploads.id })
        .pipe(Effect.map((rows) => rows.length === 1)),
    changeImages: (organisationId, issueId, evidenceId, { publish, remove }) =>
      Effect.gen(function* () {
        const published = publish?.mediaIds.length
          ? yield* db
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
          ? yield* db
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
        const [removed] = yield* db
          .update(issueEvidence)
          .set({
            version: change.version,
            removedById: change.removedById,
            removedAt: sql`now()`,
            updatedAt: sql`now()`,
          })
          .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
          .returning();
        if (!removed) return undefined;
        const ready = yield* reads.images(organisationId, [evidenceId]);
        yield* db
          .update(uploads)
          .set(deletedUpload(uploads))
          .where(entryImagesFilter(uploads, organisationId, evidenceId));
        return yield* advance(organisationId, issueId, evidenceId, ready.length);
      }),
  };
}
