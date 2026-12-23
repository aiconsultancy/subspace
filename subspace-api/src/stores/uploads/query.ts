import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { UploadIdentity } from "../chat-uploads/contract";
import type { NewUpload } from "../media-writes/contract";

type UploadTable = typeof postgres.uploads | typeof sqlite.uploads;
type UploadKind = (typeof postgres.uploads.$inferSelect)["kind"];

/** The upload kinds an issue's attachment routes see: its images and files, never evidence. */
export const attachmentKinds = ["image", "file"] as const satisfies readonly UploadKind[];
type Scope = UploadIdentity & {
  readonly kind?: UploadKind;
  readonly issueId?: string | null;
};

export const uploadRowFilter = (table: UploadTable, { organisationId, id, kind, issueId }: Scope) =>
  and(
    eq(table.organisationId, organisationId),
    eq(table.id, id.toLowerCase()),
    kind === undefined ? undefined : eq(table.kind, kind),
    issueId ? eq(table.issueId, issueId) : undefined,
  );

export const pendingUploadCutoff = (now: Date) => new Date(now.valueOf() - 3_600_000);

export const uploadPurgeEligible = (table: UploadTable, expiration: Date, pendingCutoff: Date) =>
  and(
    isNull(table.purgedAt),
    or(isNull(table.writeLeaseUntil), lte(table.writeLeaseUntil, expiration)),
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
    // An officer may upload identical bytes for two different crew members.
    upload.relayedCrew
      ? sql`(${table.relayedCrew} ->> 'name' = ${upload.relayedCrew.name}
            and ${table.relayedCrew} ->> 'model' = ${upload.relayedCrew.model})`
      : isNull(table.relayedCrew),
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

/**
 * The one transition to `deleted`, for every way an upload ends: a failed or expired write, the
 * cleanup and a removal. A published upload keeps its client ID and replay key, so a retry learns
 * it was removed; a pending one releases them, so a retry can start again.
 */
export const deletedUpload = (table: UploadTable) => {
  const unlessPending = (column: SQLWrapper) =>
    sql`case when ${eq(table.state, "pending")} then null else ${column} end`;
  return {
    state: "deleted" as const,
    clientId: unlessPending(table.clientId),
    idempotencyKey: unlessPending(table.idempotencyKey),
  };
};

/** The same deletion transition for a handwritten update. */
export const deletedUploadAssignments = (table: UploadTable) => {
  const deleted = deletedUpload(table);
  return sql`${sql.identifier(table.state.name)} = ${sql.param(deleted.state, table.state)},
    ${sql.identifier(table.clientId.name)} = ${deleted.clientId},
    ${sql.identifier(table.idempotencyKey.name)} = ${deleted.idempotencyKey}`;
};

const deleteUploadStatement = (
  table: UploadTable,
  row: UploadIdentity,
  eligible: SQL | undefined,
  leaseUntil?: Date | null,
) => sql`
  update ${table} set ${deletedUploadAssignments(table)}
    ${
      leaseUntil === undefined
        ? sql.empty()
        : sql`, ${sql.identifier(table.writeLeaseUntil.name)} = ${sql.param(leaseUntil, table.writeLeaseUntil)}`
    }
  where ${and(uploadRowFilter(table, row), eligible)}
  returning ${table.id}
`;

/** Releases an expired pending reservation without changing its cleanup lease. */
export const discardPendingUpload = (table: UploadTable, row: UploadIdentity) =>
  deleteUploadStatement(table, row, eq(table.state, "pending"));

/** Discards a reservation and records when its PUT can be cleaned up. */
export const discardUpload = (table: UploadTable, row: UploadIdentity, leaseUntil: Date | null) =>
  deleteUploadStatement(
    table,
    row,
    and(inArray(table.state, ["deleted", "pending"]), isNull(table.purgedAt)),
    leaseUntil,
  );

export const eligibleUploads = (table: UploadTable, expiration: Date, pendingCutoff: Date) => sql`
  select ${table.id}, ${table.organisationId} as "organisationId" from ${table}
  where ${uploadPurgeEligible(table, expiration, pendingCutoff)}
  order by ${table.createdAt} asc limit 100
`;

export const markUploadPurged = (
  table: UploadTable,
  row: UploadIdentity,
  expiration: Date,
  now: SQL,
) => sql`
  update ${table} set ${sql.identifier(table.purgedAt.name)} = ${now}
  where ${and(
    uploadRowFilter(table, row),
    eq(table.state, "deleted"),
    isNull(table.purgedAt),
    or(isNull(table.writeLeaseUntil), lte(table.writeLeaseUntil, expiration)),
  )}
`;

export const claimUploadStatement = (
  table: UploadTable,
  row: UploadIdentity,
  expiration: Date,
  pendingCutoff: Date,
) => deleteUploadStatement(table, row, uploadPurgeEligible(table, expiration, pendingCutoff));
