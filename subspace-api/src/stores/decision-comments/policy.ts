import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { DecisionCommentInput } from "../../decision-comments";
import { isAdministrator, type Member } from "../../identity";
import { newMentionIds, validatedMentionsWith } from "../../mentions";
import { confirmStanding } from "../../people";
import { cursorAfter, cursorAnchor, encodeCursor, readCursor } from "../../paging";
import { problem } from "../../problems";
import { dateTime, dateTimeOrNull } from "../../validation";
import {
  classifyComment,
  type CommentContent,
  commentContentsWith,
  prepareCommentChangeWith,
} from "../comment-lifecycle";
import { decisionMember } from "../decision-reads/contract";
import type { DecisionWriteStore } from "../decision-writes/contract";
import { decisionMissingWith } from "../decision-access/policy";
import type { CommentRow, CommentScope, decisionCommentStatements } from "./query";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;
export type CommentQuery = { limit?: number; cursor?: string };
export type CommentChange =
  | { action: "edit"; version: number; body: string; needsAttention?: boolean }
  | { action: "remove"; version: number };

export type CommentStore = Pick<
  DecisionWriteStore,
  "decision" | "authorisation" | "audit" | "recheck"
> &
  ReturnType<typeof decisionCommentStatements<EffectDrizzleQueryError>> & {
    mentionPeople: (ids: string[]) => Query<readonly Member[]>;
  };

const hidden = (row: CommentRow) => row.deletedAt !== null;

function commentDto(row: CommentRow, content: CommentContent) {
  return {
    id: row.id,
    kind: row.kind,
    needsAttention: row.needsAttention,
    decisionId: row.decisionId,
    parentCommentId: row.parentCommentId,
    authorUserId: row.authorUserId,
    author: decisionMember({
      id: row.authorUserId,
      displayName: row.authorName,
      active: row.authorActive,
      agentRank: row.authorRank,
    }),
    ...content,
    version: row.version,
    createdAt: dateTime(row.createdAt),
    editedAt: dateTimeOrNull(row.editedAt),
    deletedAt: dateTimeOrNull(row.deletedAt),
    replyCount: row.replyCount,
  };
}

function commentViews(store: CommentStore, rows: readonly CommentRow[]) {
  return Effect.gen(function* () {
    const { contents } = yield* commentContentsWith(store.mentionPeople, rows);
    return rows.map((row, index) => commentDto(row, contents[index]!));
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

function requireComment(store: CommentStore, scope: CommentScope, id: string) {
  return Effect.gen(function* () {
    const [row] = yield* store.select(scope, { id: id.toLowerCase() });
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
    const rows = yield* store.select(scope, { root, limit, anchor });
    const selected = rows.slice(0, limit);
    const last = selected.at(-1);
    return {
      items: yield* commentViews(store, selected),
      nextCursor:
        last && rows.length > limit
          ? cursorAfter(key, encodeCursor(last.cursorTime, last.id))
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
    // A service identity's standing and credential under the lock; for every other caller the
    // write transaction's `currentActor` has already read their membership again.
    if (member.service) yield* confirmStanding(store.recheck, member);
    const decision = yield* requireDecision(store, member, reference, true);
    const scope = { org: member.organisationId, decisionId: decision.id };
    const root = payload.parentCommentId?.toLowerCase() ?? null;
    const parent = root ? yield* requireComment(store, scope, root) : null;
    if (parent) yield* requireRoot(parent, true);
    const body = payload.body.trim();
    if (member.service && newMentionIds(body).length)
      return yield* Effect.fail(problem(403, "A service identity cannot mention people."));
    const mentionUserIds = yield* validatedMentionsWith(store.mentionPeople, body);
    const id = crypto.randomUUID();
    const needsAttention = payload.needsAttention === true;
    const kind = yield* classifyComment(
      store.mentionPeople,
      member,
      body,
      needsAttention,
      parent?.authorUserId,
    );
    yield* store.insert(scope, id, member.id.toLowerCase(), { body, kind, needsAttention }, root);
    yield* store.audit({
      action: "decision.comment-added",
      entityType: "Decision",
      entityId: decision.id,
      projectId: decision.projectId,
      summary: "Commented on a project decision.",
      changes: { commentId: id, parentCommentId: root, mentionUserIds, kind, needsAttention },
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
    const plan = yield* prepareCommentChangeWith(
      store.mentionPeople,
      {
        authorId: row.authorUserId,
        parentCommentId: row.parentCommentId,
        needsAttention: row.needsAttention,
        body: row.body,
        version: row.version,
        deletedAt: row.deletedAt,
      },
      member.id,
      change,
      isAdministrator(member),
    );
    if (!plan) return (yield* commentViews(store, [row]))[0]!;
    const deleting = change.action === "remove";
    if (plan.action === "edit") {
      const needsAttention = plan.needsAttention ?? row.needsAttention;
      const parent = row.parentCommentId
        ? yield* requireComment(store, scope, row.parentCommentId)
        : null;
      const kind = yield* classifyComment(
        store.mentionPeople,
        member,
        plan.body,
        needsAttention,
        parent?.authorUserId,
      );
      yield* store.update(scope, row.id, { body: plan.body, kind, needsAttention });
    } else {
      yield* store.update(scope, row.id, null);
    }
    const saved = yield* requireComment(store, scope, row.id);
    yield* store.audit({
      action: deleting ? "decision.comment-deleted" : "decision.comment-edited",
      entityType: "Decision",
      entityId: decision.id,
      projectId: decision.projectId,
      summary: deleting ? "Deleted a decision comment." : "Edited a decision comment.",
      changes: {
        commentId: row.id,
        mentionUserIds: plan.mentionUserIds,
        kind: saved.kind,
        needsAttention: saved.needsAttention,
      },
    });
    return (yield* commentViews(store, [saved]))[0]!;
  });
}
