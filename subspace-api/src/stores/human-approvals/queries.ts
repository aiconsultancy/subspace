import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { currentDocumentRevision } from "../documents/query";
import { issueDocumentJoin, type IssueDocumentTables } from "../documents/issue-home";
import { issueMediaFilter } from "../media-reads/query";
import type { ApprovalScope } from "./contract";

export const frontendLabelFilter = (
  labels: typeof postgres.labels | typeof sqlite.labels,
  organisationId: string,
  labelIds: readonly string[],
) =>
  and(
    eq(labels.organisationId, organisationId),
    inArray(labels.id, labelIds),
    sql`lower(${labels.name}) = 'frontend'`,
  );

export const readyImageCandidateFilter = (
  uploads: typeof postgres.uploads | typeof sqlite.uploads,
  organisationId: string,
  issueId: string,
  imageIds: readonly string[],
) =>
  and(
    issueMediaFilter(uploads, organisationId, issueId, { kind: "image", state: "ready" }),
    inArray(uploads.id, imageIds),
  );

export function humanApprovalEvidenceQueries(
  schema: IssueDocumentTables & Pick<typeof postgres | typeof sqlite, "documentRevisions">,
  organisationId: string,
) {
  const { documents: docs, issueDocuments: metadata } = schema;
  const evidence = (issueId: string) =>
    and(
      eq(docs.organisationId, organisationId),
      eq(docs.homeIssueId, issueId),
      isNull(docs.archivedAt),
    );
  return {
    metadataJoin: issueDocumentJoin(schema),
    currentRevisionJoin: currentDocumentRevision(schema),
    documents: (issueId: string, scope: ApprovalScope) =>
      and(
        evidence(issueId),
        or(
          and(isNull(docs.typeId), inArray(metadata.type, scope.builtIn)),
          inArray(docs.typeId, scope.custom),
          scope.frontend ? eq(metadata.type, "design") : sql`false`,
        ),
      ),
    designs: (issueId: string) => and(evidence(issueId), eq(metadata.type, "design")),
  };
}
