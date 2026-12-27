import { and, eq, isNotNull } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

export type IssueDocumentTables = Pick<
  typeof postgres | typeof sqlite,
  "documents" | "issueDocuments"
>;

/** Metadata belongs to the same organisation and to an issue home. */
export function issueDocumentJoin({ documents, issueDocuments }: IssueDocumentTables) {
  return and(
    eq(documents.organisationId, issueDocuments.organisationId),
    eq(documents.id, issueDocuments.id),
    isNotNull(documents.homeIssueId),
  );
}
