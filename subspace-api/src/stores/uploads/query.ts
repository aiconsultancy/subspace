import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { UploadIdentity } from "../chat-uploads/contract";
import type { NewUpload } from "../media-writes/contract";

type UploadTable = typeof postgres.uploads | typeof sqlite.uploads;
type UploadKind = (typeof postgres.uploads.$inferSelect)["kind"];

/** The upload kinds an issue's attachment routes see: its images and files, never evidence. */
export const attachmentKinds = ["image", "file"] as const satisfies readonly UploadKind[];
/** What an image or file belongs to: an issue, or a project without any issue. */
export type MediaOwnerType = "issue" | "project";
type Scope = UploadIdentity & {
  readonly kind?: UploadKind;
  readonly issueId?: string | null;
  readonly projectId?: string | null;
  /** Limits the row to one owner type, so an issue route never reaches a project's file or the reverse. */
  readonly owner?: MediaOwnerType;
};

export const uploadRowFilter = (
  table: UploadTable,
  { organisationId, id, kind, issueId, projectId, owner }: Scope,
) =>
  and(
    eq(table.organisationId, organisationId),
    eq(table.id, id.toLowerCase()),
    kind === undefined ? undefined : eq(table.kind, kind),
    issueId ? eq(table.issueId, issueId) : undefined,
    projectId ? eq(table.projectId, projectId) : undefined,
    owner === undefined ? undefined : ownerFilter(table, owner),
  );

/** The rows of one owner type. An issue's files have an issue; a project's files have only a project. */
export const ownerFilter = (table: UploadTable, owner: MediaOwnerType) =>
  owner === "issue"
    ? and(isNotNull(table.issueId), isNull(table.projectId))
    : and(isNotNull(table.projectId), isNull(table.issueId));

export const uploadPurgeEligible = (table: UploadTable, expiration: Date, pendingCutoff: Date) =>
  and(
    isNull(table.purgedAt),
    or(
      eq(table.state, "deleted"),
      lt(table.expiresAt, expiration),
      and(eq(table.state, "pending"), lt(table.createdAt, pendingCutoff)),
    ),
  );

/** A repeat copy may reuse a ready attachment but must not race a pending copy. */
export const originalAttachment = (table: UploadTable, upload: NewUpload) => ({
  where: and(
    eq(table.organisationId, upload.organisationId),
    upload.issueId === null ? isNull(table.issueId) : eq(table.issueId, upload.issueId),
    upload.projectId === null ? isNull(table.projectId) : eq(table.projectId, upload.projectId),
    eq(table.kind, upload.kind),
    eq(table.uploadedById, upload.uploadedById),
    eq(table.fileName, upload.fileName),
    eq(table.contentType, upload.contentType),
    eq(table.sha256, upload.sha256),
    inArray(table.state, ["ready", "pending"]),
  ),
  order: [desc(sql`(${eq(table.state, "ready")})`), asc(table.createdAt)],
});

export const uploadStateQuery = (table: UploadTable, row: UploadIdentity) => sql`
  select ${table.state} from ${table} where ${uploadRowFilter(table, row)}
`;

export const setUploadState = (
  table: UploadTable,
  row: Scope,
  state: "ready" | "removed" | "deleted",
) => sql`
  update ${table} set ${sql.identifier(table.state.name)} = ${sql.param(state, table.state)}
  where ${uploadRowFilter(table, row)}
`;

export const discardPendingUpload = (table: UploadTable, row: UploadIdentity) => sql`
  ${setUploadState(table, row, "deleted")} and ${eq(table.state, "pending")}
`;

export const eligibleUploads = (table: UploadTable, expiration: Date, pendingCutoff: Date) => sql`
  select ${table.id}, ${table.organisationId} as "organisationId" from ${table}
  where ${uploadPurgeEligible(table, expiration, pendingCutoff)}
  order by ${table.createdAt} asc limit 100
`;

export const markUploadPurged = (table: UploadTable, row: UploadIdentity, now: SQL) => sql`
  update ${table} set ${sql.identifier(table.purgedAt.name)} = ${now}
  where ${and(uploadRowFilter(table, row), isNull(table.purgedAt))}
`;

/** Recheck eligibility in the atomic claim. The caller only needs to know if a row was returned. */
export const claimUploadStatement = (
  table: UploadTable,
  row: UploadIdentity,
  expiration: Date,
  pendingCutoff: Date,
) => sql`
  update ${table} set ${sql.identifier(table.state.name)} = ${sql.param("deleted", table.state)}
  where ${and(uploadRowFilter(table, row), uploadPurgeEligible(table, expiration, pendingCutoff))}
  returning 1
`;
