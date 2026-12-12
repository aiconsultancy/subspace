import { Effect } from "effect";
import { uploadWriteLease } from "../../storage";
import * as sqlite from "../../db/sqlite-schema";
import {
  type AppendSqliteIssueActivity,
  type SqliteIssueTransaction,
} from "../issue-activity/sqlite";
import { cursorTimeFromDate } from "../../paging";
import { issueScopeReadsSqlite, issueScopeWritesSqlite } from "../issue-scope/sqlite";
import type { IssueEvidenceReadStore, IssueEvidenceStore } from "./contract";
import { projectEvidencePage, type ProjectEvidenceSqliteRow } from "./project-query";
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
    projectPage: (organisationId, ...args) =>
      tx
        .all<ProjectEvidenceSqliteRow>(
          projectEvidencePage("sqlite", organisationId.toLowerCase(), ...args),
        )
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({ ...row, latest: cursorTimeFromDate(new Date(row.latest)) })),
          ),
        ),
    latestEntries: (organisationId, issueIds) =>
      tx
        .select()
        .from(issueEvidence)
        .where(latestEvidenceFilter(issueEvidence, organisationId, issueIds))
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
    publishImages: (organisationId, issueId, reservedFor, evidenceId, mediaIds) =>
      tx
        .update(uploads)
        .set({ state: "ready", evidenceId, writeLeaseUntil: null })
        .where(pendingEvidenceImagesFilter(uploads, organisationId, issueId, reservedFor, mediaIds))
        .returning(),
    deleteImages: (organisationId, evidenceId, mediaIds) =>
      tx
        .update(uploads)
        .set({ state: "deleted" })
        .where(entryImagesFilter(uploads, organisationId, evidenceId, mediaIds))
        .pipe(Effect.asVoid),
  };
}
