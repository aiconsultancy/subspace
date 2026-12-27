import { and, eq, inArray, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { attachmentKinds } from "../uploads/query";

type MediaTables = Pick<
  typeof postgres | typeof sqlite,
  "uploads" | "comments" | "issueDocuments" | "issueDocumentRevisions"
>;

export const issueMediaPath = "/api/v1/issues/";
export const issueMediaRoutes = { image: "media/", file: "attachments/" };
export const issueMediaReferencePrefix = "subspace-media:";
export const legacyIssueMediaReferencePrefix = "nett-media:";

type LinkedIssue = {
  readonly id: string;
  readonly organisationId: string;
};

/** Bind the media rules to native tables and the engine's text expressions. */
export function issueMediaQueries(
  { uploads, comments, issueDocuments, issueDocumentRevisions }: MediaTables,
  idText: SQLWrapper,
  contains: (body: SQLWrapper, target: SQLWrapper) => SQL,
) {
  const image = sql`${issueMediaPath + issueMediaRoutes.image} || ${idText}`;
  const attachment = sql`${issueMediaPath + issueMediaRoutes.file} || ${idText}`;
  const reference = sql`${issueMediaReferencePrefix} || ${idText}`;
  const legacy = sql`${legacyIssueMediaReferencePrefix} || ${idText}`;

  // Include quoted and historical references. A false positive is safer than deleting linked bytes.
  const references = (body: SQLWrapper) =>
    sql`((${uploads.kind} = 'image' and ${contains(body, image)})
      or ${contains(body, attachment)} or ${contains(body, reference)} or ${contains(body, legacy)})`;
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
            join ${issueDocumentRevisions} on ${issueDocumentRevisions.documentId} = ${issueDocuments.id}
              and ${issueDocumentRevisions.organisationId} = ${issueDocuments.organisationId}
            where ${issueDocuments.organisationId} = ${uploads.organisationId}
              and ${issueDocuments.issueId} = ${uploads.issueId}
              and ${references(issueDocumentRevisions.content)})
        )`,
      ),
    /** Ready images and files a body may reference. Evidence screenshots cannot be embedded. */
    readyUploads: (organisationId: string, issueId: string, ids: readonly string[]) =>
      and(
        issueUploads(organisationId, issueId, ids),
        inArray(uploads.kind, attachmentKinds),
        eq(uploads.state, "ready"),
      ),
  };
}
