import { and, eq, inArray, isNull, ne, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

import { issueDocumentJoin, type IssueDocumentTables } from "../documents/issue-home";

type ApprovalTargetTables = IssueDocumentTables & Pick<typeof postgres | typeof sqlite, "issues">;

export type ApprovalTargetRef = {
  readonly documentId: string;
  readonly issueId: string;
};

/**
 * Whether a decision asks for a document or design approval, as `approvalTarget` reads `choices`:
 * either field present and not null. `->>` reads a JSON field as text on both pinned engines, so a
 * stored JSON null counts as absent on each, as it does in `approvalTarget`.
 */
export const approvalDecision = (choices: SQLWrapper) =>
  sql`(${choices} ->> 'documentApproval' is not null or ${choices} ->> 'designApproval' is not null)`;

/**
 * The approval target's document and issue, bound to the caller's native columns. Ids must already
 * be in the backend's stored form.
 */
export function approvalTargetQueries<S extends ApprovalTargetTables>(schema: S) {
  const documents = column(schema, "documents");
  const metadata = column(schema, "issueDocuments");
  const issues = column(schema, "issues");
  const scope = (organisationId: string, target: ApprovalTargetRef) =>
    and(
      eq(documents.organisationId, organisationId),
      eq(documents.id, target.documentId),
      eq(documents.homeIssueId, target.issueId),
    );
  return {
    type: {
      type: column(metadata, "type"),
      documentTypeId: column(documents, "typeId"),
    },
    reference: column(metadata, "reference"),
    metadataJoin: issueDocumentJoin(schema),
    // The metadata join only accepts issue homes.
    issueId: sql`${documents.homeIssueId}`.mapWith(documents.id),
    issueJoin: and(
      eq(issues.organisationId, documents.organisationId),
      eq(issues.id, documents.homeIssueId),
    ),
    scope,
    current: (
      organisationId: string,
      projectId: string,
      target: ApprovalTargetRef & { readonly documentRevision: number },
      field: "designApproval" | "documentApproval",
    ) =>
      and(
        scope(organisationId, target),
        field === "designApproval" ? eq(metadata.type, "design") : ne(metadata.type, "design"),
        eq(documents.revisionNumber, target.documentRevision),
        isNull(documents.archivedAt),
        eq(issues.projectId, projectId),
        isNull(issues.archivedAt),
      ),
    visible: (projectIds: SQL, issueVisible: SQL) =>
      and(inArray(metadata.originalProjectId, projectIds), issueVisible),
  };
}
