import { and, eq, inArray, isNull, ne, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type ApprovalTargetTables = Pick<typeof postgres | typeof sqlite, "issueDocuments" | "issues">;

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
  const documents = column(schema, "issueDocuments");
  const issues = column(schema, "issues");
  const scope = (organisationId: string, target: ApprovalTargetRef) =>
    and(
      eq(documents.organisationId, organisationId),
      eq(documents.id, target.documentId),
      eq(documents.issueId, target.issueId),
    );
  return {
    type: {
      type: column(documents, "type"),
      documentTypeId: column(documents, "documentTypeId"),
    },
    reference: column(documents, "reference"),
    issueJoin: and(
      eq(issues.organisationId, documents.organisationId),
      eq(issues.id, documents.issueId),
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
        field === "designApproval" ? eq(documents.type, "design") : ne(documents.type, "design"),
        eq(documents.currentRevision, target.documentRevision),
        isNull(documents.archivedAt),
        eq(issues.projectId, projectId),
        isNull(issues.archivedAt),
      ),
    visible: (projectIds: SQL, issueVisible: SQL) =>
      and(inArray(documents.originalProjectId, projectIds), issueVisible),
  };
}
