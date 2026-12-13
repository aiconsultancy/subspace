import { and, count, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { issueEvidence, uploads } from "../../schema";
import { issueScopeReadsPostgres, issueScopeWritesPostgres } from "../issue-scope/postgres";
import { deletedUpload, discardPendingUpload } from "../uploads/query";
import type { IssueEvidenceReadStore, IssueEvidenceStore } from "./contract";
import { assembleProjectEvidencePage, type ProjectEvidenceRow } from "./project-page";
import { projectEvidencePage } from "./project-query";
import {
  entryImageInState,
  entryImagesFilter,
  evidenceImagesFilter,
  evidenceImageReplayFilter,
  evidenceReplayFilter,
  evidenceRowScope,
  evidenceUploadKind,
  liveEvidenceFilter,
  newestEvidenceFirst,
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
  const reads = postgresIssueEvidenceReadStore(db);
  const readyImages = (organisationId: string, evidenceId: string) =>
    reads.images(organisationId, [evidenceId]);
  /** Advances the media revision after a screenshot transition and reads the result. */
  const advance = (organisationId: string, issueId: string, evidenceId: string, count: number) =>
    Effect.gen(function* () {
      const [entry] = yield* db
        .update(issueEvidence)
        .set({ mediaRevision: sql`${issueEvidence.mediaRevision} + ${count}` })
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .returning();
      return { entry: entry!, images: yield* readyImages(organisationId, evidenceId) };
    });
  return {
    ...reads,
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
    publishImage: (organisationId, issueId, evidenceId, mediaId) =>
      Effect.gen(function* () {
        const [image] = yield* db
          .update(uploads)
          .set({ state: "ready" })
          .where(entryImageInState(uploads, organisationId, evidenceId, mediaId, "pending"))
          .returning();
        if (!image) return undefined;
        return { image, ...(yield* advance(organisationId, issueId, evidenceId, 1)) };
      }),
    removeImage: (organisationId, issueId, evidenceId, mediaId) =>
      Effect.gen(function* () {
        const [image] = yield* db
          .update(uploads)
          .set(deletedUpload(uploads))
          .where(entryImageInState(uploads, organisationId, evidenceId, mediaId, "ready"))
          .returning({ id: uploads.id });
        if (!image) return undefined;
        return yield* advance(organisationId, issueId, evidenceId, 1);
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
        const published = yield* readyImages(organisationId, evidenceId);
        yield* db
          .update(uploads)
          .set(deletedUpload(uploads))
          .where(entryImagesFilter(uploads, organisationId, evidenceId));
        if (!published.length) return { entry: removed, images: [] };
        return yield* advance(organisationId, issueId, evidenceId, published.length);
      }),
  };
}
