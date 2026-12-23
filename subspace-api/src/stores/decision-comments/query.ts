import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { discussionKinds } from "../../comment-kinds";
import type { Member } from "../../identity";
import { cursorTimeFromDate, type CursorPosition } from "../../paging";

type CommentFields = {
  body: string;
  kind: (typeof discussionKinds)[number];
  needsAttention: boolean;
};

export type CommentRow = CommentFields & {
  id: string;
  decisionId: string;
  parentCommentId: string | null;
  authorUserId: string;
  authorName: string;
  authorActive: boolean;
  authorRank: Member["agentRank"];
  version: number;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
  replyCount: number;
  cursorTime: string;
};

export type RawCommentRow = Omit<
  CommentRow,
  | "needsAttention"
  | "authorActive"
  | "createdAt"
  | "editedAt"
  | "deletedAt"
  | "replyCount"
  | "cursorTime"
> & {
  needsAttention: boolean | number;
  authorActive: boolean | number;
  createdAt: Date | number | string;
  editedAt: Date | number | string | null;
  deletedAt: Date | number | string | null;
  replyCount: number | string;
  cursorTime: string | null;
};

function decodeComment(row: RawCommentRow): CommentRow {
  const createdAt = new Date(row.createdAt);
  return {
    ...row,
    needsAttention: Boolean(row.needsAttention),
    authorActive: Boolean(row.authorActive),
    createdAt,
    editedAt: row.editedAt === null ? null : new Date(row.editedAt),
    deletedAt: row.deletedAt === null ? null : new Date(row.deletedAt),
    replyCount: Number(row.replyCount),
    cursorTime: row.cursorTime ?? cursorTimeFromDate(createdAt),
  };
}

export type CommentScope = { org: string; decisionId: string };
type Page = { root: string | null; limit: number; anchor?: CursorPosition };
type Lookup = { id: string } | Page;

type QueryFragments = {
  position: SQL;
  anchorTime: (anchor: CursorPosition) => SQL;
  now: SQL;
};

export const commentCreatedAt = sql`c.created_at`;

function commentSelection(scope: CommentScope, lookup: Lookup, fragments: QueryFragments) {
  const page = "limit" in lookup ? lookup : undefined;
  const anchor = page?.anchor;
  const after =
    anchor &&
    sql`and (c.created_at, c.id) > (${fragments.anchorTime(anchor)}, ${anchor.id.toLowerCase()})`;
  const match =
    "id" in lookup
      ? sql`c.id = ${lookup.id}`
      : lookup.root
        ? sql`c.parent_comment_id = ${lookup.root}`
        : sql`c.parent_comment_id is null`;

  return sql`
    select c.id, c.decision_id as "decisionId", c.parent_comment_id as "parentCommentId",
      c.author_user_id as "authorUserId", u.display_name as "authorName", u.active as "authorActive",
      u.agent_rank as "authorRank", c.kind, c.needs_attention as "needsAttention", c.body, c.version, c.created_at as "createdAt",
      c.edited_at as "editedAt", c.deleted_at as "deletedAt", ${fragments.position} as "cursorTime",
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

const boolSql = (value: boolean) => (value ? sql`true` : sql`false`);

function insertComment(
  scope: CommentScope,
  id: string,
  author: string,
  fields: CommentFields,
  root: string | null,
) {
  return sql`
    insert into decision_comments (id, organisation_id, decision_id, author_user_id, body,
      parent_comment_id, kind, needs_attention)
    values (${id}, ${scope.org}, ${scope.decisionId}, ${author}, ${fields.body}, ${root},
      ${fields.kind}, ${boolSql(fields.needsAttention)})
  `;
}

function changeComment(scope: CommentScope, id: string, fields: CommentFields | null, now: SQL) {
  const change = fields
    ? sql`body = ${fields.body}, kind = ${fields.kind},
        needs_attention = ${boolSql(fields.needsAttention)}, edited_at = ${now}`
    : sql`body = '', deleted_at = ${now}`;
  return sql`
    update decision_comments set version = version + 1, ${change}
    where organisation_id = ${scope.org} and decision_id = ${scope.decisionId} and id = ${id}
  `;
}

/** Bind the shared statements to the transaction's native clock, cursor and row decoder. */
export function decisionCommentStatements<E>(
  read: (statement: SQL) => Effect.Effect<readonly RawCommentRow[], E>,
  write: (statement: SQL) => Effect.Effect<void, E>,
  fragments: QueryFragments,
) {
  return {
    select: (scope: CommentScope, lookup: Lookup) =>
      read(commentSelection(scope, lookup, fragments)).pipe(
        Effect.map((rows) => rows.map(decodeComment)),
      ),
    insert: (
      scope: CommentScope,
      id: string,
      author: string,
      fields: CommentFields,
      root: string | null,
    ) => write(insertComment(scope, id, author, fields, root)),
    update: (scope: CommentScope, id: string, fields: CommentFields | null) =>
      write(changeComment(scope, id, fields, fragments.now)),
  };
}
