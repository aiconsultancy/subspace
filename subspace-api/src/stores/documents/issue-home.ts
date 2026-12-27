import { and, eq, isNotNull, sql } from "drizzle-orm";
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

/** The home of a row that `issueDocumentJoin` accepted, so never null. */
export const homeIssueId = ({ documents }: Pick<IssueDocumentTables, "documents">) =>
  sql`${documents.homeIssueId}`.mapWith(documents.id);

export const homeIssueJoin = ({
  documents,
  issues,
}: Pick<typeof postgres | typeof sqlite, "documents" | "issues">) =>
  and(eq(issues.organisationId, documents.organisationId), eq(issues.id, documents.homeIssueId));
