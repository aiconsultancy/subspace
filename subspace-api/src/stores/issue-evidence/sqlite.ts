import { and, count, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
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

const { issueEvidence, uploads } = sqlite;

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
        .select()
        .from(uploads)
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
        .pipe(
          Effect.flatMap((rows) =>
            assembleProjectEvidencePage(rows, filters.groupBy, limit, (ids) =>
              tx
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
      tx
        .select()
        .from(uploads)
        .where(servedEvidenceImageFilter(uploads, organisationId, issueId, evidenceId, mediaId))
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
  const readyImages = (organisationId: string, evidenceId: string) =>
    reads.images(organisationId, [evidenceId]);
  /** Advances the media revision after a screenshot transition and reads the result. */
  const advance = (organisationId: string, issueId: string, evidenceId: string, count: number) =>
    Effect.gen(function* () {
      const [entry] = yield* tx
        .update(issueEvidence)
        .set({ mediaRevision: sql`${issueEvidence.mediaRevision} + ${count}` })
        .where(evidenceRowScope(issueEvidence, organisationId, issueId, evidenceId))
        .returning();
      return { entry: entry!, images: yield* readyImages(organisationId, evidenceId) };
    });
  return {
    ...reads,
    ...issueScopeWritesSqlite(tx, append),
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
    imageCount: (organisationId, evidenceId) =>
      tx
        .select({ count: count() })
        .from(uploads)
        .where(entryImagesFilter(uploads, organisationId, evidenceId))
        .pipe(Effect.map(([row]) => row?.count ?? 0)),
    insertPendingImage: (organisationId, issueId, image) =>
      tx
        .insert(uploads)
        .values({ organisationId, issueId, kind: evidenceUploadKind, ...image })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    publishImage: (organisationId, issueId, evidenceId, mediaId) =>
      Effect.gen(function* () {
        const [image] = yield* tx
          .update(uploads)
          .set({ state: "ready" })
          .where(entryImageInState(uploads, organisationId, evidenceId, mediaId, "pending"))
          .returning();
        if (!image) return undefined;
        return { image, ...(yield* advance(organisationId, issueId, evidenceId, 1)) };
      }),
    removeImage: (organisationId, issueId, evidenceId, mediaId) =>
      Effect.gen(function* () {
        const [image] = yield* tx
          .update(uploads)
          .set(deletedUpload(uploads))
          .where(entryImageInState(uploads, organisationId, evidenceId, mediaId, "ready"))
          .returning({ id: uploads.id });
        if (!image) return undefined;
        return yield* advance(organisationId, issueId, evidenceId, 1);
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
        const published = yield* readyImages(organisationId, evidenceId);
        yield* tx
          .update(uploads)
          .set(deletedUpload(uploads))
          .where(entryImagesFilter(uploads, organisationId, evidenceId));
        if (!published.length) return { entry: removed, images: [] };
        return yield* advance(organisationId, issueId, evidenceId, published.length);
      }),
  };
}
