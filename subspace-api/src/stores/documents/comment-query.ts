import { and, asc, eq, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type { InboxCursorAnchor } from "../../paging";
import type * as postgres from "../../schema";

type Tables = Pick<typeof postgres | typeof sqlite, "documentComments" | "documentSubscriptions">;

/** The queries of the comments of one document that the caller can read, and of their choice to follow it. */
export function documentCommentQueries<S extends Tables>(
  schema: S,
  member: { readonly organisationId: string; readonly id: string },
  milliseconds: (time: SQLWrapper) => SQLWrapper,
) {
  const comments = column(schema, "documentComments");
  const subscriptions = column(schema, "documentSubscriptions");
  const time = milliseconds(comments.createdAt);
  const inDocument = (documentId: string) =>
    and(eq(comments.organisationId, member.organisationId), eq(comments.documentId, documentId));
  // Apart, as a selection from one table drops the table's name from its own columns.
  const isReply = sql`reply.organisation_id = ${comments.organisationId}
    and reply.document_id = ${comments.documentId} and reply.parent_comment_id = ${comments.id}`;
  return {
    fields: {
      comment: comments,
      replyCount: sql`(select count(*) from ${comments} as reply where ${isReply})`.mapWith(Number),
    },
    row: (documentId: string, id: string) => and(inDocument(documentId), eq(comments.id, id)),
    page: (documentId: string, root: string | null, after?: InboxCursorAnchor) =>
      and(
        inDocument(documentId),
        root ? eq(comments.parentCommentId, root) : isNull(comments.parentCommentId),
        after &&
          sql`(${time}, ${comments.id}) >
            (${sql.param(after.createdAt, comments.createdAt)}, ${sql.param(after.id, comments.id)})`,
      ),
    ordering: [asc(time), asc(comments.id)],
    subscription: {
      fields: {
        subscribed: column(subscriptions, "subscribed"),
        explicitChoice: column(subscriptions, "explicitChoice"),
      },
      own: (documentId: string) =>
        and(
          eq(subscriptions.organisationId, member.organisationId),
          eq(subscriptions.documentId, documentId),
          eq(subscriptions.userId, member.id),
        ),
    },
  };
}
