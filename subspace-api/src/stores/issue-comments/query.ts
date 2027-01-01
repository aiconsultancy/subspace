import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { RootFilters } from "./contract";
import { activityPageQuery, type ActivityCursorAnchor, type InboxCursorAnchor } from "../../paging";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";

type Tables = Pick<typeof postgres | typeof sqlite, "comments" | "users" | "issueActivity">;

/** Matches a root and every reply to that root, using the same scope as the foreign key. */
export function commentRootIsArchived(comments: Tables["comments"]) {
  // Use the row already in hand for roots. A reply probes just its own parent.
  return sql`(case when ${comments.parentCommentId} is null then ${comments.archivedAt}
    else (select root.archived_at from ${comments} as root
      where root.organisation_id = ${comments.organisationId}
        and root.issue_id = ${comments.issueId}
        and root.id = ${comments.parentCommentId})
    end is not null)`;
}

export function commentQueries(
  { comments, users, issueActivity }: Tables,
  org: string,
  timelineMilliseconds = sql`${issueActivity.createdAt}`,
  commentMilliseconds = sql`coalesce(${comments.originalCreatedAt}, ${comments.createdAt})`,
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
    activeStatus: (issueId: string, authorId: string) =>
      and(
        issue(issueId),
        eq(comments.authorId, authorId),
        sql`${comments.kind} = 'status'`,
        isNull(comments.deletedAt),
        isNull(comments.archivedAt),
      ),
    discussion: (issueId: string, filters: RootFilters, after?: InboxCursorAnchor) => {
      const time = after && sql.param(after.createdAt, comments.createdAt);
      return and(
        issue(issueId),
        isNull(comments.parentCommentId),
        filters.archived ? isNotNull(comments.archivedAt) : isNull(comments.archivedAt),
        filters.from === undefined
          ? undefined
          : filters.from === "people"
            ? isNull(users.agentRank)
            : isNotNull(users.agentRank),
        filters.kind && inArray(comments.kind, [...filters.kind]),
        after && time
          ? or(
              gt(commentMilliseconds, time),
              and(eq(commentMilliseconds, time), gt(comments.id, after.id)),
            )
          : undefined,
      );
    },
    oldestFirst: [asc(commentMilliseconds), asc(comments.id)] as const,
    replyCount: sql`(select count(*) from ${comments} as reply where
        reply.organisation_id = ${comments.organisationId} and reply.issue_id = ${comments.issueId}
        and reply.parent_comment_id = ${comments.id})`.mapWith(Number),
    // Both reads name the issue, so that the index that starts with it can serve them.
    firstReplies: (issueId: string, rootIds: readonly string[], limit: number) =>
      and(
        issue(issueId),
        sql`${comments.id} in (select id from (
          select ${comments.id} as id, row_number() over (
            partition by ${comments.parentCommentId} order by ${commentMilliseconds}, ${comments.id}
          ) as place
          from ${comments}
          where ${and(issue(issueId), inArray(comments.parentCommentId, [...rootIds]))}
        ) as ranked where place <= ${limit})`,
      ),
    row,
    root: (issueId: string, commentId: string) =>
      and(row(issueId, commentId), isNull(comments.parentCommentId), isNull(comments.deletedAt)),
    replies,
    thread: (issueId: string, rootId: string) => or(row(issueId, rootId), replies(issueId, rootId)),
    authorJoin: and(eq(users.organisationId, org), eq(users.id, comments.authorId)),
    actorJoin: and(eq(users.organisationId, org), eq(users.id, issueActivity.actorId)),
    timeline: (issueId: string, after?: ActivityCursorAnchor, kind?: string) => {
      const page = activityPageQuery(
        timelineMilliseconds,
        issueActivity.createdAt,
        issueActivity.id,
        after,
      );
      const where = and(
        eq(issueActivity.organisationId, org),
        eq(issueActivity.issueId, issueId),
        kind ? eq(issueActivity.kind, kind) : undefined,
        sql`(${issueActivity.kind} not in ('comment.created', 'comment.edited', 'comment.deleted', 'comment.resolved')
          or lower(coalesce(${issueActivity.data}->>'commentId', '')) not in (
            select cast(${comments.id} as text) from ${comments}
            where ${issue(issueId)} and ${commentRootIsArchived(comments)}
          )
        )`,
        page.where,
      );
      return { where, orderBy: page.orderBy };
    },
  };
}
