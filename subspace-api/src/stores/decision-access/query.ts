import { and, eq, inArray, isNull, ne, type SQL } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type ApprovalTargetTables = Pick<typeof postgres | typeof sqlite, "issueDocuments" | "issues">;

export type ApprovalTargetRef = {
  readonly documentId: string;
  readonly issueId: string;
};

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
    visible: (projectIds: SQL, issueIds: SQL) =>
      and(inArray(documents.originalProjectId, projectIds), inArray(documents.issueId, issueIds)),
  };
}
