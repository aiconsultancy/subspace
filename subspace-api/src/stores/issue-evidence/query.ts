import { and, asc, desc, eq, inArray, isNull, sql, type SQLWrapper } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { uploadRowFilter } from "../uploads/query";
import type { UploadIdentity } from "../chat-uploads/contract";

type Evidence = typeof postgres.issueEvidence | typeof sqlite.issueEvidence;
type Uploads = typeof postgres.uploads | typeof sqlite.uploads;

/** Evidence screenshots are their own upload kind, never an issue image or attachment. */
export const evidenceUploadKind = "evidence";

export const pendingEvidenceImage = (uploads: Uploads, row: UploadIdentity) =>
  and(uploadRowFilter(uploads, { ...row, kind: evidenceUploadKind }), eq(uploads.state, "pending"));

export const evidenceReplayFilter = (
  evidence: Evidence,
  organisationId: string,
  creatorId: string,
  key: string,
) =>
  and(
    eq(evidence.organisationId, organisationId),
    eq(evidence.createdById, creatorId),
    eq(evidence.idempotencyKey, key),
  );

export const evidenceImageReplayFilter = (
  uploads: Uploads,
  organisationId: string,
  evidenceId: string,
  uploaderId: string,
  key: string,
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.kind, evidenceUploadKind),
    eq(uploads.evidenceId, evidenceId),
    eq(uploads.uploadedById, uploaderId),
    eq(uploads.idempotencyKey, key),
  );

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

const liveEvidenceScope = (
  evidence: Evidence,
  organisationId: string | SQLWrapper,
  issueId: string | SQLWrapper,
) =>
  and(
    eq(evidence.organisationId, organisationId),
    eq(evidence.issueId, issueId),
    isNull(evidence.removedAt),
  );

export const liveEvidenceForIssue = (
  evidence: Evidence,
  organisationId: string | SQLWrapper,
  issueId: SQLWrapper,
) => sql`(select 1 from ${evidence} where ${liveEvidenceScope(evidence, organisationId, issueId)})`;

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
    liveEvidenceScope(evidence, organisationId, issueId),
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

/**
 * A ready screenshot in the caller's organisation. Removing an entry deletes its
 * screenshots in the same transaction, and publishing checks the entry again, so a ready
 * screenshot's entry is live.
 */
export const servedEvidenceImageFilter = (
  uploads: Uploads,
  organisationId: string,
  mediaId: string,
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.id, mediaId.toLowerCase()),
    eq(uploads.kind, evidenceUploadKind),
    eq(uploads.state, "ready"),
  );

/** The pending and ready screenshots of an entry, or a subset by UUID. */
export const entryImagesFilter = (
  uploads: Uploads,
  organisationId: string,
  evidenceId: string,
  mediaIds?: readonly string[],
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.kind, evidenceUploadKind),
    eq(uploads.evidenceId, evidenceId.toLowerCase()),
    mediaIds === undefined ? undefined : inArray(uploads.id, mediaIds),
    inArray(uploads.state, ["pending", "ready"]),
  );

/** Deletion preserves replay keys only for screenshots that were published. */
export const deletedEvidenceImageKey = (uploads: Uploads) =>
  sql`case when ${uploads.state} = 'pending' then null else ${uploads.idempotencyKey} end`;

/** The pending reservations being published together, scoped to their original owner. */
export const pendingEvidenceImagesFilter = (
  uploads: Uploads,
  organisationId: string,
  issueId: string,
  reservedFor: string | null,
  mediaIds: readonly string[],
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.issueId, issueId),
    reservedFor === null ? isNull(uploads.evidenceId) : eq(uploads.evidenceId, reservedFor),
    inArray(uploads.id, mediaIds),
    eq(uploads.kind, evidenceUploadKind),
    eq(uploads.state, "pending"),
  );
