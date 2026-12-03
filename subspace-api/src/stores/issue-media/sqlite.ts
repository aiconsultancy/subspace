import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import type { SqliteDatabase } from "../../db/sqlite";
import { comments, documentRevisions, issueDocuments, uploads } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import {
  type IssueForMediaRemoval,
  issueMediaPath,
  issueMediaRoutes,
  localMediaWith,
  mediaRemovalWith,
} from "../../issue-media";

function references(body: SQLWrapper) {
  // The pinned locale folds two non-ASCII letters to ASCII: İ to i and K to k.
  // Neither the reference prefixes nor the UUID can contain k.
  const folded = sql`lower(replace(${body}, 'İ', 'i'))`;
  const route = sql`case when ${uploads.kind} = 'image' then ${issueMediaRoutes.image} else ${issueMediaRoutes.file} end`;
  return sql`(
    instr(${folded}, ${issueMediaPath} || (${route}) || ${uploads.id}) > 0
    or instr(${folded}, 'nett-media:' || ${uploads.id}) > 0
  )`;
}

/** Run this on the write transaction when deciding whether to remove an upload. */
export function mediaRemovalSqlite(
  db: Pick<SqliteDatabase, "select">,
  issue: IssueForMediaRemoval,
  ids: readonly string[],
) {
  return mediaRemovalWith(issue, ids, (ids) =>
    db
      .select({ id: uploads.id })
      .from(uploads)
      .where(
        and(
          eq(uploads.organisationId, issue.organisationId.toLowerCase()),
          eq(uploads.issueId, issue.id.toLowerCase()),
          inArray(
            uploads.id,
            ids.map((id) => id.toLowerCase()),
          ),
          sql`(
            ${references(sql`${issue.description}`)}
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
      ),
  );
}

/** Strict validation uses the caller's SQLite write transaction rather than a row lock. */
export function localMediaSqlite(
  db: Pick<SqliteDatabase, "select">,
  member: Pick<Member, "organisationId">,
  issueId: string,
  body?: string | null,
  strict = false,
) {
  return localMediaWith(
    (ids) =>
      db
        .select()
        .from(uploads)
        .where(
          and(
            eq(uploads.organisationId, member.organisationId),
            eq(uploads.issueId, issueId.toLowerCase()),
            eq(uploads.state, "ready"),
            inArray(uploads.id, ids),
          ),
        )
        .orderBy(uploads.id),
    body,
    strict,
  );
}
