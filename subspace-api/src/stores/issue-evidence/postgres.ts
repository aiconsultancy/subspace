import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { uploadWriteLease } from "../../storage";
import { type Database } from "../../db";
import { issueEvidence, uploads } from "../../schema";
import { issueScopeReadsPostgres, issueScopeWritesPostgres } from "../issue-scope/postgres";
import type { IssueEvidenceReadStore, IssueEvidenceStore } from "./contract";
import { projectEvidencePage, type ProjectEvidenceRow } from "./project-query";
import {
  entryImagesFilter,
  evidenceImagesFilter,
  evidenceRowScope,
  evidenceUploadKind,
  latestEvidenceFilter,
  liveEvidenceFilter,
  newestEvidenceFirst,
  pendingEvidenceImagesFilter,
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
    projectPage: (...args) =>
      db.execute<ProjectEvidenceRow>(projectEvidencePage("postgres", ...args), "objects"),
    latestEntries: (organisationId, issueIds) =>
      db
        .select()
        .from(issueEvidence)
        .where(latestEvidenceFilter(issueEvidence, organisationId, issueIds))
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
  return {
    ...postgresIssueEvidenceReadStore(db),
    ...issueScopeWritesPostgres(db),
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
    publishImages: (organisationId, issueId, reservedFor, evidenceId, mediaIds) =>
      db
        .update(uploads)
        .set({ state: "ready", evidenceId, writeLeaseUntil: null })
        .where(pendingEvidenceImagesFilter(uploads, organisationId, issueId, reservedFor, mediaIds))
        .returning(),
    deleteImages: (organisationId, evidenceId, mediaIds) =>
      db
        .update(uploads)
        .set({ state: "deleted" })
        .where(entryImagesFilter(uploads, organisationId, evidenceId, mediaIds))
        .pipe(Effect.asVoid),
  };
}
