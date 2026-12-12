import { and, count, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { issueEvidence, uploads } from "../../schema";
import { issueScopeReadsPostgres, issueScopeWritesPostgres } from "../issue-scope/postgres";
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
  pendingEvidenceImageFilter,
  servedEvidenceImageFilter,
  uploadOrder,
} from "./query";

type Db = (typeof Database)["Service"];

/** The evidence reads, on the connection or transaction the caller holds. */
export function postgresIssueEvidenceReadStore(db: Db): IssueEvidenceReadStore {
  return {
    ...issueScopeReadsPostgres(db),
    entries: (organisationId, issueId, limit, after) =>
      db
        .select()
        .from(issueEvidence)
        .where(liveEvidenceFilter(issueEvidence, organisationId, issueId, after))
        .orderBy(...newestEvidenceFirst(issueEvidence))
        .limit(limit),
    images: (organisationId, evidenceIds) =>
      db
        .select()
        .from(uploads)
        .where(evidenceImagesFilter(uploads, organisationId, evidenceIds))
        .orderBy(...uploadOrder(uploads)),
    projectPage: (organisationId, projectId, policy, filters, limit, after) =>
      db
        .execute<ProjectEvidenceRow>(
          projectEvidencePage("postgres", organisationId, projectId, policy, filters, limit, after),
          "objects",
        )
        .pipe(
          Effect.flatMap((rows) =>
            assembleProjectEvidencePage(rows, filters.groupBy, limit, (ids) =>
              db
                .select()
                .from(issueEvidence)
                .where(
                  and(
                    eq(issueEvidence.organisationId, organisationId),
                    inArray(issueEvidence.id, ids),
                  ),
                )
                .orderBy(...newestEvidenceFirst(issueEvidence)),
            ),
          ),
        ),
    servedImage: (organisationId, issueId, evidenceId, mediaId) =>
      db
        .select()
        .from(uploads)
        .where(servedEvidenceImageFilter(uploads, organisationId, issueId, evidenceId, mediaId))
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
  return {
    ...postgresIssueEvidenceReadStore(db),
    ...issueScopeWritesPostgres(db),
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
    incrementMediaRevision: (organisationId, issueId, evidenceId, count) =>
      db
        .update(issueEvidence)
        .set({ mediaRevision: sql`${issueEvidence.mediaRevision} + ${count}` })
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    markRemoved: (organisationId, issueId, evidenceId, change) =>
      db
        .update(issueEvidence)
        .set({
          version: change.version,
          removedById: change.removedById,
          removedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    imageCount: (organisationId, evidenceId) =>
      db
        .select({ count: count() })
        .from(uploads)
        .where(entryImagesFilter(uploads, organisationId, evidenceId))
        .pipe(Effect.map(([row]) => row?.count ?? 0)),
    insertPendingImage: (organisationId, issueId, image) =>
      db
        .insert(uploads)
        .values({ organisationId, issueId, kind: evidenceUploadKind, ...image })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    image: (organisationId, evidenceId, mediaId) =>
      db
        .select()
        .from(uploads)
        .where(entryImagesFilter(uploads, organisationId, evidenceId, mediaId))
        .pipe(Effect.map(([row]) => row)),
    markImageReady: (organisationId, mediaId) =>
      db
        .update(uploads)
        .set({ state: "ready" })
        .where(pendingEvidenceImageFilter(uploads, organisationId, mediaId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    deleteImages: (organisationId, evidenceId, mediaId) =>
      db
        .update(uploads)
        .set({ state: "deleted", idempotencyKey: deletedEvidenceImageKey(uploads) })
        .where(entryImagesFilter(uploads, organisationId, evidenceId, mediaId))
        .pipe(Effect.asVoid),
  };
}
