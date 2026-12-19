import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { InboxCursorAnchor } from "../../paging";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  "comments" | "users" | "issueActivity" | "decisions"
>;

/** Matches a root and every reply to that root, using the same scope as the foreign key. */
export function commentRootIsArchived(comments: Tables["comments"]) {
  return sql`exists (select 1 from ${comments} as root
    where root.organisation_id = ${comments.organisationId}
      and root.issue_id = ${comments.issueId}
      and root.id = coalesce(${comments.parentCommentId}, ${comments.id})
      and root.archived_at is not null)`;
}

export function commentQueries(
  { comments, users, issueActivity, decisions }: Tables,
  org: string,
  timelineMilliseconds = sql`${issueActivity.createdAt}`,
) {
  const organisation = eq(comments.organisationId, org);
  const issue = (issueId: string) => and(organisation, eq(comments.issueId, issueId));
  const row = (issueId: string, commentId: string) =>
    and(issue(issueId), eq(comments.id, commentId));
  const replies = (issueId: string, rootId: string) =>
    and(issue(issueId), eq(comments.parentCommentId, rootId));
  return {
    rows: (issueId?: string, commentId?: string) =>
      and(
        issueId ? issue(issueId) : organisation,
        commentId ? eq(comments.id, commentId) : undefined,
      ),
    rowsByIds: (issueId: string, commentIds: readonly string[]) =>
      and(issue(issueId), inArray(comments.id, [...commentIds])),
    discussion: (issueId: string, archived: boolean) =>
      and(
        issue(issueId),
        archived ? commentRootIsArchived(comments) : sql`not ${commentRootIsArchived(comments)}`,
      ),
    row,
    root: (issueId: string, commentId: string) =>
      and(row(issueId, commentId), isNull(comments.parentCommentId), isNull(comments.deletedAt)),
    replies,
    thread: (issueId: string, rootId: string) => or(row(issueId, rootId), replies(issueId, rootId)),
    authorJoin: and(eq(users.organisationId, org), eq(users.id, comments.authorId)),
    actorJoin: and(eq(users.organisationId, org), eq(users.id, issueActivity.actorId)),
    timelineOrder: [desc(timelineMilliseconds), asc(issueActivity.id)] as const,
    timeline: (issueId: string, after?: InboxCursorAnchor) => {
      const afterTime = after ? sql.param(after.createdAt, issueActivity.createdAt) : undefined;
      return and(
        eq(issueActivity.organisationId, org),
        eq(issueActivity.issueId, issueId),
        sql`(${issueActivity.kind} not in ('comment.created', 'comment.edited', 'comment.deleted', 'comment.resolved')
          or coalesce(${issueActivity.data}->>'commentId', '') not in (
            select cast(${comments.id} as text) from ${comments}
            where ${issue(issueId)} and ${commentRootIsArchived(comments)}
          )
        )`,
        after && afterTime
          ? or(
              lt(timelineMilliseconds, afterTime),
              and(eq(timelineMilliseconds, afterTime), gt(issueActivity.id, after.id)),
            )
          : undefined,
      );
    },
    decisionRefs: (ids: readonly string[]) =>
      and(eq(decisions.organisationId, org), inArray(decisions.id, ids)),
  };
}
