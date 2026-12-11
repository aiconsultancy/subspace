import { sql, type SQL } from "drizzle-orm";
import type { Member } from "../../identity";
import { cursorTime, type CursorPosition } from "../../paging";

export type CommentRow = {
  id: string;
  decisionId: string;
  parentCommentId: string | null;
  authorUserId: string;
  authorName: string;
  authorActive: number | boolean;
  authorRank: Member["agentRank"];
  body: string;
  version: number;
  createdAt: number | Date | string;
  editedAt: number | Date | string | null;
  deletedAt: number | Date | string | null;
  replyCount: number | string;
  cursorTime: string | null;
};

type Scope = { org: string; decisionId: string };
type Page = { root: string | null; limit: number; anchor?: CursorPosition };
type Lookup = { id: string } | Page;

export function commentSelection(scope: Scope, lookup: Lookup, engine: "postgres" | "sqlite") {
  const page = "limit" in lookup ? lookup : undefined;
  const anchor = page?.anchor;
  const anchorTime =
    anchor &&
    (engine === "postgres" ? sql`cast(${anchor.time} as timestamptz)` : sql`${anchor.timeMs}`);
  const after =
    anchor && sql`and (c.created_at, c.id) > (${anchorTime}, ${anchor.id.toLowerCase()})`;
  const position = engine === "postgres" ? cursorTime(sql`c.created_at`) : sql`null`;
  const match =
    "id" in lookup
      ? sql`c.id = ${lookup.id}`
      : lookup.root
        ? sql`c.parent_comment_id = ${lookup.root}`
        : sql`c.parent_comment_id is null`;

  return sql`
    select c.id, c.decision_id as "decisionId", c.parent_comment_id as "parentCommentId",
      c.author_user_id as "authorUserId", u.display_name as "authorName", u.active as "authorActive",
      u.agent_rank as "authorRank", c.body, c.version, c.created_at as "createdAt",
      c.edited_at as "editedAt", c.deleted_at as "deletedAt", ${position} as "cursorTime",
      case when c.parent_comment_id is null then (
        select count(*) from decision_comments r
        where r.organisation_id = c.organisation_id and r.decision_id = c.decision_id
          and r.parent_comment_id = c.id
      ) else 0 end as "replyCount"
    from decision_comments c
    join users u on u.organisation_id = c.organisation_id and u.id = c.author_user_id
    where c.organisation_id = ${scope.org} and c.decision_id = ${scope.decisionId} and ${match}
    ${after ?? sql``}
    order by c.created_at, c.id
    ${page ? sql`limit ${page.limit + 1}` : sql``}
  `;
}

export function insertComment(
  scope: Scope,
  id: string,
  author: string,
  body: string,
  root: string | null,
) {
  return sql`
    insert into decision_comments (id, organisation_id, decision_id, author_user_id, body, parent_comment_id)
    values (${id}, ${scope.org}, ${scope.decisionId}, ${author}, ${body}, ${root})
  `;
}

export const setCommentBody = (scope: Scope, id: string, body: string | null, now: SQL) => sql`
  update decision_comments
  set version = version + 1, ${body === null ? sql`body = '', deleted_at = ${now}` : sql`body = ${body}, edited_at = ${now}`}
  where organisation_id = ${scope.org} and decision_id = ${scope.decisionId} and id = ${id}
`;
