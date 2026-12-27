import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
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
  {
    issueDocuments: docs,
    issueDocumentRevisions: revs,
  }: Pick<typeof postgres | typeof sqlite, "issueDocuments" | "issueDocumentRevisions">,
  organisationId: string,
) {
  const evidence = (issueId: string) =>
    and(
      eq(docs.organisationId, organisationId),
      eq(docs.issueId, issueId),
      isNull(docs.archivedAt),
    );
  return {
    currentRevisionJoin: and(
      eq(docs.organisationId, revs.organisationId),
      eq(docs.id, revs.documentId),
      eq(docs.currentRevision, revs.number),
    ),
    documents: (issueId: string, scope: ApprovalScope) =>
      and(
        evidence(issueId),
        or(
          and(isNull(docs.documentTypeId), inArray(docs.type, scope.builtIn)),
          inArray(docs.documentTypeId, scope.custom),
          scope.frontend ? eq(docs.type, "design") : sql`false`,
        ),
      ),
    designs: (issueId: string) => and(evidence(issueId), eq(docs.type, "design")),
  };
}
