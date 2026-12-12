import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type Evidence = typeof postgres.issueEvidence | typeof sqlite.issueEvidence;
type Uploads = typeof postgres.uploads | typeof sqlite.uploads;

/** Evidence screenshots are their own upload kind, never an issue image or attachment. */
export const evidenceUploadKind = "evidence";

export const evidenceRowScope = (
  evidence: Evidence,
  organisationId: string,
  issueId: string,
  evidenceId: string,
) =>
  and(
    eq(evidence.organisationId, organisationId),
    eq(evidence.issueId, issueId),
    eq(evidence.id, evidenceId.toLowerCase()),
  );

/**
 * An issue's live entries. A cursor names the last entry seen, and the next page compares with
 * that entry's own stored creation time, so neither engine's timestamp precision is lost.
 */
export const liveEvidenceFilter = (
  evidence: Evidence,
  organisationId: string,
  issueId: string,
  after?: string,
) =>
  and(
    eq(evidence.organisationId, organisationId),
    eq(evidence.issueId, issueId),
    isNull(evidence.removedAt),
    after === undefined
      ? undefined
      : sql`(${evidence.createdAt}, ${evidence.id}) < (
          select anchor.created_at, anchor.id from ${evidence} anchor
          where anchor.organisation_id = ${organisationId}
            and anchor.issue_id = ${issueId} and anchor.id = ${after})`,
  );

export const newestEvidenceFirst = (evidence: Evidence) => [
  desc(evidence.createdAt),
  desc(evidence.id),
];

/** The ready screenshots of the given entries, whose UUIDs are unique across issues. */
export const evidenceImagesFilter = (
  uploads: Uploads,
  organisationId: string,
  evidenceIds: readonly string[],
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.kind, evidenceUploadKind),
    inArray(uploads.evidenceId, [...evidenceIds]),
    eq(uploads.state, "ready"),
  );

export const uploadOrder = (uploads: Uploads) => [asc(uploads.createdAt), asc(uploads.id)];

/** How many of each issue's newest live entries a project evidence page shows. */
export const issueEvidencePreviewSize = 6;

/** Rank the page's live entries once, then look up only the retained UUIDs. */
export const latestEvidenceFilter = (
  evidence: Evidence,
  organisationId: string,
  issueIds: readonly string[],
) =>
  inArray(
    evidence.id,
    sql`(select ranked.id from (
        select ${evidence.id}, row_number() over (
          partition by ${evidence.issueId} order by ${sql.join(newestEvidenceFirst(evidence), sql`, `)}
        ) as entry_rank
        from ${evidence}
        where ${and(
          eq(evidence.organisationId, organisationId),
          inArray(evidence.issueId, [...issueIds]),
          isNull(evidence.removedAt),
        )}
      ) ranked where ranked.entry_rank <= ${issueEvidencePreviewSize})`,
  );

/**
 * A ready screenshot, found by the entry route's three IDs. Removing an entry deletes its
 * screenshots in the same transaction, and publishing checks the entry again, so a ready
 * screenshot's entry is live.
 */
export const servedEvidenceImageFilter = (
  uploads: Uploads,
  organisationId: string,
  issueId: string,
  evidenceId: string,
  mediaId: string,
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.issueId, issueId),
    eq(uploads.evidenceId, evidenceId.toLowerCase()),
    eq(uploads.id, mediaId.toLowerCase()),
    eq(uploads.kind, evidenceUploadKind),
    eq(uploads.state, "ready"),
  );

/** The pending and ready screenshots of an entry, or one of them. */
export const entryImagesFilter = (
  uploads: Uploads,
  organisationId: string,
  evidenceId: string,
  mediaId?: string,
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.kind, evidenceUploadKind),
    eq(uploads.evidenceId, evidenceId.toLowerCase()),
    mediaId === undefined ? undefined : eq(uploads.id, mediaId.toLowerCase()),
    inArray(uploads.state, ["pending", "ready"]),
  );

/** The one pending evidence screenshot a finished upload makes ready. */
export const pendingEvidenceImageFilter = (
  uploads: Uploads,
  organisationId: string,
  mediaId: string,
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.id, mediaId.toLowerCase()),
    eq(uploads.kind, evidenceUploadKind),
    eq(uploads.state, "pending"),
  );
