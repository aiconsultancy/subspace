import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  "comments" | "users" | "issueActivity" | "decisions"
>;

export function commentQueries({ comments, users, issueActivity, decisions }: Tables, org: string) {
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
    row,
    root: (issueId: string, commentId: string) =>
      and(row(issueId, commentId), isNull(comments.parentCommentId), isNull(comments.deletedAt)),
    replies,
    thread: (issueId: string, rootId: string) => or(row(issueId, rootId), replies(issueId, rootId)),
    authorJoin: and(eq(users.organisationId, org), eq(users.id, comments.authorId)),
    actorJoin: and(eq(users.organisationId, org), eq(users.id, issueActivity.actorId)),
    timeline: (issueId: string) =>
      and(eq(issueActivity.organisationId, org), eq(issueActivity.issueId, issueId)),
    decisionRefs: (ids: readonly string[]) =>
      and(eq(decisions.organisationId, org), inArray(decisions.id, ids)),
  };
}
