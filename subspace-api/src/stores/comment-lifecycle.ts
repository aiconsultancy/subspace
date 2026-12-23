import { Effect } from "effect";
import type { Member } from "../identity";
import { markdownMentions, mentionStatusesFor, validatedMentionsWith } from "../mentions";
import { problem } from "../problems";

type Change =
  | { action: "edit"; body: string; version?: number; needsAttention?: boolean }
  | { action: "remove"; version?: number }
  | { action: "resolve"; resolved: boolean; version?: number };

type CommentState = {
  authorId: string;
  needsAttention?: boolean;
  body: string;
  version: number;
  deletedAt: Date | null;
  resolvedAt?: Date | null;
};

type ReadPeople<E> = (ids: string[]) => Effect.Effect<readonly Member[], E>;

export function classifyComment<E>(
  readPeople: ReadPeople<E>,
  author: Pick<Member, "agentRank">,
  body: string,
  needsAttention: boolean,
  parentAuthor?: string,
) {
  return Effect.gen(function* () {
    if (!author.agentRank || needsAttention) return "comment" as const;
    const ids = markdownMentions(body).map(({ userId }) => userId);
    if (parentAuthor) ids.push(parentAuthor);
    if (!ids.length) return "update" as const;
    const people = yield* readPeople(ids);
    // A project-scoped service cannot look up other people. Keep an
    // unresolvable reply visible instead of assuming it is agent traffic.
    if (parentAuthor && !people.some((person) => person.id === parentAuthor))
      return "comment" as const;
    return people.some((person) => !person.agentRank) ? ("comment" as const) : ("update" as const);
  });
}

function planCommentChange(
  comment: CommentState,
  actorId: string,
  change: Change,
  mayRemoveOthers: boolean,
) {
  return Effect.gen(function* () {
    if (
      comment.authorId !== actorId &&
      (change.action === "edit" || (change.action === "remove" && !mayRemoveOthers))
    )
      return yield* Effect.fail(problem(403, "You cannot change this comment."));
    if (change.version !== undefined && change.version !== comment.version)
      return yield* Effect.fail(problem(409, "The comment version is stale.", comment.version));

    if (comment.deletedAt) {
      if (change.action === "remove") return null;
      return yield* Effect.fail(problem(409, "The comment has been deleted."));
    }
    if (change.action === "edit") {
      const body = change.body.trim();
      return body === comment.body &&
        (change.needsAttention === undefined || change.needsAttention === comment.needsAttention)
        ? null
        : { ...change, body };
    }
    if (change.action === "resolve" && change.resolved === Boolean(comment.resolvedAt)) return null;
    return change;
  });
}

export function prepareCommentChangeWith<E>(
  readPeople: ReadPeople<E>,
  comment: CommentState,
  actorId: string,
  change: Change,
  mayRemoveOthers: boolean,
) {
  return Effect.gen(function* () {
    const plan = yield* planCommentChange(comment, actorId, change, mayRemoveOthers);
    if (!plan) return null;
    const mentionUserIds =
      plan.action === "edit"
        ? yield* validatedMentionsWith(readPeople, plan.body, comment.body)
        : [];
    return { ...plan, mentionUserIds };
  });
}

export type CommentContent = { body: string; mentions: ReturnType<typeof mentionStatusesFor> };

export function commentContentsWith<E>(
  readPeople: ReadPeople<E>,
  rows: readonly { body: string; deletedAt: Date | null }[],
  additionalIds: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const content = rows.map((row) => {
      const body = row.deletedAt ? "" : row.body;
      return { body, mentions: markdownMentions(body) };
    });
    const ids = [
      ...new Set([
        ...additionalIds,
        ...content.flatMap(({ mentions }) => mentions.map(({ userId }) => userId)),
      ]),
    ];
    const people = new Map((yield* readPeople(ids)).map((person) => [person.id, person]));
    return {
      people,
      contents: content.map(({ body, mentions }): CommentContent => ({
        body,
        mentions: mentionStatusesFor(mentions, people),
      })),
    };
  });
}
