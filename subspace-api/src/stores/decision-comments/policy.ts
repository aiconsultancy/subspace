import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { DecisionCommentInput } from "../../decision-comments";
import { isAdministrator, type Member } from "../../identity";
import { markdownMentions, mentionStatuses, validatedMentionsWith } from "../../mentions";
import {
  cursorAfter,
  cursorAnchor,
  cursorTimeFromDate,
  encodeCursor,
  readCursor,
} from "../../paging";
import { problem } from "../../problems";
import { dateTime, dateTimeOrNull } from "../../validation";
import { decisionMember } from "../decision-reads/contract";
import type { DecisionWriteStore } from "../decision-writes/contract";
import { decisionMissingWith } from "../decision-access/policy";
import { type CommentRow, commentSelection, insertComment, setCommentBody } from "./query";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;
export type CommentQuery = { limit?: number; cursor?: string };
export type CommentChange = { version: number; body: string } | { version: number };

export type CommentStore = Pick<DecisionWriteStore, "decision" | "authorisation" | "audit"> & {
  engine: "postgres" | "sqlite";
  now: SQL;
  select: (statement: SQL) => Query<readonly CommentRow[]>;
  write: (statement: SQL) => Query<void>;
  mentionPeople: (ids: string[]) => Query<readonly Member[]>;
};

const hidden = (row: CommentRow) => row.deletedAt !== null;

function commentDto(row: CommentRow, people: ReadonlyMap<string, Member>) {
  return {
    id: row.id,
    decisionId: row.decisionId,
    parentCommentId: row.parentCommentId,
    authorUserId: row.authorUserId,
    author: decisionMember({
      id: row.authorUserId,
      displayName: row.authorName,
      active: Boolean(row.authorActive),
      agentRank: row.authorRank,
    }),
    body: hidden(row) ? "" : row.body,
    version: row.version,
    createdAt: dateTime(new Date(row.createdAt)),
    editedAt: dateTimeOrNull(row.editedAt === null ? null : new Date(row.editedAt)),
    deletedAt: dateTimeOrNull(row.deletedAt === null ? null : new Date(row.deletedAt)),
    replyCount: Number(row.replyCount),
    mentions: hidden(row) ? [] : mentionStatuses(row.body, people),
  };
}

function commentViews(store: CommentStore, rows: readonly CommentRow[]) {
  return Effect.gen(function* () {
    const ids = [
      ...new Set(
        rows.flatMap((row) =>
          hidden(row) ? [] : markdownMentions(row.body).map(({ userId }) => userId),
        ),
      ),
    ];
    const people = new Map((yield* store.mentionPeople(ids)).map((person) => [person.id, person]));
    return rows.map((row) => commentDto(row, people));
  });
}

function requireDecision(store: CommentStore, member: Member, reference: string, write = false) {
  return Effect.gen(function* () {
    const joined = yield* store.decision(reference);
    if (!joined)
      return yield* decisionMissingWith(store.authorisation, member, "Decision not found.");
    if (write && joined.project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the project before changing decision comments."),
      );
    return joined.decision;
  });
}

function requireComment(
  store: CommentStore,
  scope: { org: string; decisionId: string },
  id: string,
) {
  return Effect.gen(function* () {
    const [row] = yield* store.select(
      commentSelection(scope, { id: id.toLowerCase() }, store.engine),
    );
    if (!row) return yield* Effect.fail(problem(404, "Comment not found."));
    return row;
  });
}

function requireRoot(row: CommentRow, creatingReply = false) {
  return row.parentCommentId || (creatingReply && hidden(row))
    ? Effect.fail(problem(404, "Comment thread not found."))
    : Effect.void;
}

export function listDecisionCommentsWith(
  store: CommentStore,
  member: Member,
  reference: string,
  { limit = 50, cursor }: CommentQuery,
  rootId?: string,
) {
  return Effect.gen(function* () {
    const decision = yield* requireDecision(store, member, reference);
    const scope = { org: member.organisationId, decisionId: decision.id };
    const root = rootId?.toLowerCase() ?? null;
    if (root) yield* requireRoot(yield* requireComment(store, scope, root));
    const key = { ...scope, root };
    const anchor = yield* readCursor(yield* cursorAnchor(key, cursor));
    const rows = yield* store.select(
      commentSelection(scope, { root, limit, anchor }, store.engine),
    );
    const selected = rows.slice(0, limit);
    const last = selected.at(-1);
    return {
      items: yield* commentViews(store, selected),
      nextCursor:
        last && rows.length > limit
          ? cursorAfter(
              key,
              encodeCursor(
                last.cursorTime ?? cursorTimeFromDate(new Date(last.createdAt)),
                last.id,
              ),
            )
          : null,
    };
  });
}

export function getDecisionCommentWith(
  store: CommentStore,
  member: Member,
  reference: string,
  id: string,
) {
  return Effect.gen(function* () {
    const decision = yield* requireDecision(store, member, reference);
    const row = yield* requireComment(
      store,
      { org: member.organisationId, decisionId: decision.id },
      id,
    );
    return (yield* commentViews(store, [row]))[0]!;
  });
}

export function createDecisionCommentWith(
  store: CommentStore,
  member: Member,
  reference: string,
  payload: typeof DecisionCommentInput.Type,
) {
  return Effect.gen(function* () {
    const decision = yield* requireDecision(store, member, reference, true);
    const scope = { org: member.organisationId, decisionId: decision.id };
    const root = payload.parentCommentId?.toLowerCase() ?? null;
    if (root) yield* requireRoot(yield* requireComment(store, scope, root), true);
    const body = payload.body.trim();
    const mentionUserIds = yield* validatedMentionsWith(store.mentionPeople, body);
    const id = crypto.randomUUID();
    yield* store.write(insertComment(scope, id, member.id.toLowerCase(), body, root));
    yield* store.audit({
      action: "decision.comment-added",
      entityType: "Decision",
      entityId: decision.id,
      projectId: decision.projectId,
      summary: "Commented on a project decision.",
      changes: { commentId: id, parentCommentId: root, mentionUserIds },
    });
    const row = yield* requireComment(store, scope, id);
    return (yield* commentViews(store, [row]))[0]!;
  });
}

export function changeDecisionCommentWith(
  store: CommentStore,
  member: Member,
  reference: string,
  id: string,
  change: CommentChange,
) {
  return Effect.gen(function* () {
    const decision = yield* requireDecision(store, member, reference, true);
    const scope = { org: member.organisationId, decisionId: decision.id };
    const row = yield* requireComment(store, scope, id);
    const deleting = !("body" in change);
    if (row.authorUserId !== member.id && (!deleting || !isAdministrator(member)))
      return yield* Effect.fail(problem(403, "You cannot change this comment."));
    if (change.version !== row.version)
      return yield* Effect.fail(problem(409, "The comment version is stale.", row.version));
    if (!deleting && hidden(row))
      return yield* Effect.fail(problem(409, "The comment has been deleted."));
    const body = deleting ? null : change.body.trim();
    if (hidden(row) || body === row.body) return (yield* commentViews(store, [row]))[0]!;
    const mentionUserIds = deleting
      ? []
      : yield* validatedMentionsWith(store.mentionPeople, body, row.body);
    yield* store.write(setCommentBody(scope, row.id, body, store.now));
    yield* store.audit({
      action: deleting ? "decision.comment-deleted" : "decision.comment-edited",
      entityType: "Decision",
      entityId: decision.id,
      projectId: decision.projectId,
      summary: deleting ? "Deleted a decision comment." : "Edited a decision comment.",
      changes: { commentId: row.id, mentionUserIds },
    });
    const saved = yield* requireComment(store, scope, row.id);
    return (yield* commentViews(store, [saved]))[0]!;
  });
}
