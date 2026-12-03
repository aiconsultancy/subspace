import { and, eq, inArray, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type MediaTables = Pick<
  typeof postgres | typeof sqlite,
  "uploads" | "comments" | "issueDocuments" | "documentRevisions"
>;

export const issueMediaPath = "/api/v1/issues/";
export const issueMediaRoutes = { image: "media/", file: "attachments/" };

type LinkedIssue = {
  readonly id: string;
  readonly organisationId: string;
};

/** Bind the media rules to native tables and the engine's text expressions. */
export function issueMediaQueries(
  { uploads, comments, issueDocuments, documentRevisions }: MediaTables,
  idText: SQLWrapper,
  contains: (body: SQLWrapper, target: SQLWrapper) => SQL,
) {
  const route = sql`case when ${uploads.kind} = 'image' then ${issueMediaRoutes.image} else ${issueMediaRoutes.file} end`;
  const path = sql`${issueMediaPath} || (${route}) || ${idText}`;
  const editor = sql`'nett-media:' || ${idText}`;

  // Find both API and Markdown-editor references, including in link labels or quoted text. A
  // false positive is safer than deleting linked bytes.
  const references = (body: SQLWrapper) =>
    sql`(${contains(body, path)} or ${contains(body, editor)})`;
  const issueUploads = (organisationId: string, issueId: string, ids: readonly string[]) =>
    and(
      eq(uploads.organisationId, organisationId),
      eq(uploads.issueId, issueId),
      inArray(uploads.id, ids),
    );

  return {
    /** Uploads on the issue that its description, a comment or any document revision still references. */
    linkedUploads: (issue: LinkedIssue, description: SQLWrapper, ids: readonly string[]) =>
      and(
        issueUploads(issue.organisationId, issue.id, ids),
        sql`(
          ${references(description)}
          or exists (select 1 from ${comments}
            where ${comments.organisationId} = ${uploads.organisationId}
              and ${comments.issueId} = ${uploads.issueId}
              and ${comments.deletedAt} is null and ${references(comments.body)})
          or exists (select 1 from ${issueDocuments}
            join ${documentRevisions} on ${documentRevisions.documentId} = ${issueDocuments.id}
              and ${documentRevisions.organisationId} = ${issueDocuments.organisationId}
            where ${issueDocuments.organisationId} = ${uploads.organisationId}
              and ${issueDocuments.issueId} = ${uploads.issueId}
              and ${references(documentRevisions.content)})
        )`,
      ),
    readyUploads: (organisationId: string, issueId: string, ids: readonly string[]) =>
      and(issueUploads(organisationId, issueId, ids), eq(uploads.state, "ready")),
  };
}
