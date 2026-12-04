import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { ApprovalScope } from "./contract";

export function humanApprovalEvidenceQueries(
  {
    issueDocuments: docs,
    documentRevisions: revs,
  }: Pick<typeof postgres | typeof sqlite, "issueDocuments" | "documentRevisions">,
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
