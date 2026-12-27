import { Effect } from "effect";
import type { NewDocumentComment, Passage, PassageInput } from "../../document-comments";
import type { Member } from "../../identity";
import { validatedMentionsWith } from "../../mentions";
import { ascendingTimeKey, cursorAfter, readAscendingCursor } from "../../paging";
import { problem } from "../../problems";
import { person } from "../../projects";
import { passageContextLength, unixLines } from "../../validation";
import {
  changedColumns,
  type CommentChange,
  commentContentsWith,
  commentEvents,
  prepareCommentChangeWith,
  threadFields,
} from "../comment-lifecycle";
import { requireActive } from "./changes";
import type {
  CommentRecord,
  DocumentActivity,
  DocumentSummary,
  ProjectDocumentEdits,
  ProjectDocumentReads,
  ProjectDocumentStore,
} from "./contract";
import { requireDocument } from "./documents";
import { requireDocumentEditor } from "./rights";
import { requireRevision } from "./summaries";

type PageOptions = { readonly limit?: number; readonly cursor?: string };

function commentViews(reads: ProjectDocumentReads, rows: readonly CommentRecord[]) {
  return Effect.gen(function* () {
    const comments = rows.map(({ comment }) => comment);
    const { people, contents } = yield* commentContentsWith(
      reads.people,
      comments,
      comments.flatMap(({ authorId, resolvedById }) => [
        authorId,
        ...(resolvedById ? [resolvedById] : []),
      ]),
    );
    return rows.map(({ comment, replyCount }, index) => ({
      ...threadFields(comment, people, replyCount),
      documentId: comment.documentId,
      passage: comment.passage,
      ...contents[index]!,
      actualAuthor: person(people.get(comment.authorId))!,
    }));
  });
}

/** A comment of this document. One of another document answers as a missing one does. */
const requireComment = (reads: ProjectDocumentReads, documentId: string, id: string) =>
  Effect.flatMap(reads.comment(documentId, id.toLowerCase()), (record) =>
    record ? Effect.succeed(record) : Effect.fail(problem(404, "Comment not found.")),
  );

const commentView = (reads: ProjectDocumentReads, documentId: string, id: string) =>
  Effect.gen(function* () {
    const record = yield* requireComment(reads, documentId, id);
    return (yield* commentViews(reads, [record]))[0]!;
  });

/** The root comment of a thread. A deleted root keeps its replies but takes no new ones. */
function requireRoot(reads: ProjectDocumentReads, documentId: string, id: string, reply = false) {
  return Effect.gen(function* () {
    const root = (yield* reads.comment(documentId, id))?.comment;
    if (!root || root.parentCommentId || (reply && root.deletedAt))
      return yield* Effect.fail(problem(404, "Comment thread not found."));
  });
}

/** The root comments, or the replies to one root, oldest first. */
export function listDocumentCommentsWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  { limit = 50, cursor }: PageOptions,
  rootId?: string,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const { document } = yield* requireDocument(reads, id);
      const root = rootId?.toLowerCase() ?? null;
      if (root) yield* requireRoot(reads, document.id, root);
      const scope = { org: member.organisationId, documentComments: document.id, root };
      const after = yield* readAscendingCursor(scope, cursor);
      const found = yield* reads.comments(document.id, { root, after }, limit + 1);
      const rows = found.slice(0, limit);
      const last = rows.at(-1)?.comment;
      return {
        items: yield* commentViews(reads, rows),
        nextCursor:
          last && found.length > limit
            ? cursorAfter(scope, ascendingTimeKey(last.createdAt, last.id))
            : null,
      };
    }),
  );
}

export const getDocumentCommentWith = (
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  commentId: string,
) =>
  store.reads(member, (reads) =>
    Effect.flatMap(requireDocument(reads, id), ({ document }) =>
      commentView(reads, document.id, commentId),
    ),
  );

/** Commenting needs the right to change the document, which is the right to comment in its home. */
function requireDiscussion(tx: ProjectDocumentEdits, id: string) {
  return Effect.gen(function* () {
    const row = yield* requireDocument(tx, id);
    yield* requireDocumentEditor(tx, row.document);
    yield* requireActive(row.document);
    return row;
  });
}

/** Finds the one place in the revision that the client means, and keeps the text around it. */
function locatedPassage(
  tx: ProjectDocumentEdits,
  documentId: string,
  input: typeof PassageInput.Type,
) {
  return Effect.gen(function* () {
    const { revisionNumber } = input;
    const revision = yield* requireRevision(tx.revision(documentId, { number: revisionNumber }));
    const content = unixLines(revision.content);
    const quote = unixLines(input.quote);
    const before = unixLines(input.before ?? "");
    const after = unixLines(input.after ?? "");
    const passage = before + quote + after;
    const found = content.indexOf(passage);
    if (found < 0)
      return yield* Effect.fail(problem(400, "The quoted passage is not in that revision."));
    if (content.includes(passage, found + 1))
      return yield* Effect.fail(
        problem(400, "The passage appears more than once. Send more of the text around it."),
      );
    const start = found + before.length;
    const end = start + quote.length;
    return {
      revisionNumber,
      quote,
      // Counts characters, so that the cut never goes through one.
      before: Array.from(content.slice(0, start)).slice(-passageContextLength).join(""),
      after: Array.from(content.slice(end)).slice(0, passageContextLength).join(""),
    } satisfies Passage;
  });
}

/** Audits one change to a comment and tells everyone who hears of it. */
function record(
  tx: ProjectDocumentEdits,
  { document: { id: documentId, homeProjectId: projectId }, title }: DocumentSummary,
  change: Pick<DocumentActivity, "action" | "mentionUserIds"> & { readonly commentId: string },
) {
  const { action, commentId, mentionUserIds } = change;
  return Effect.andThen(
    tx.audit({
      action: `document.${action}`,
      entityType: "Document",
      entityId: documentId,
      projectId,
      summary: "Changed the comments of a document.",
      changes: { commentId, mentionUserIds },
    }),
    tx.announce({ documentId, title, ...change }),
  );
}

export function createDocumentCommentWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  input: typeof NewDocumentComment.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const row = yield* requireDiscussion(tx, id);
      const documentId = row.document.id;
      const parentCommentId = input.parentCommentId?.toLowerCase() ?? null;
      if (parentCommentId) {
        yield* requireRoot(tx, documentId, parentCommentId, true);
        if (input.passage)
          return yield* Effect.fail(problem(400, "A reply cannot quote a passage."));
      }
      const passage = input.passage ? yield* locatedPassage(tx, documentId, input.passage) : null;
      const body = input.body.trim();
      const mentionUserIds = yield* validatedMentionsWith(tx.people, body);
      const commentId = crypto.randomUUID();
      yield* tx.insertComment({ id: commentId, documentId, parentCommentId, body, passage });
      yield* tx.follow(documentId);
      yield* record(tx, row, { action: "comment.created", commentId, mentionUserIds });
      return yield* commentView(tx, documentId, commentId);
    }),
  );
}

export function changeDocumentCommentWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  commentId: string,
  change: CommentChange,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const row = yield* requireDiscussion(tx, id);
      const documentId = row.document.id;
      const { comment } = yield* requireComment(tx, documentId, commentId);
      const plan = yield* prepareCommentChangeWith(
        tx.people,
        comment,
        tx.actor.id,
        change,
        !tx.actor.agentRank,
      );
      if (plan) {
        yield* tx.updateComment(comment.id, {
          version: comment.version + 1,
          ...changedColumns(plan, tx.actor.id),
        });
        yield* record(tx, row, {
          action: commentEvents[plan.action],
          commentId: comment.id,
          mentionUserIds: plan.mentionUserIds,
        });
      }
      return yield* commentView(tx, documentId, comment.id);
    }),
  );
}

/** Anyone who can read a document can follow it, archived or not. */
export function chooseDocumentSubscriptionWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  subscribed: boolean,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const { document } = yield* requireDocument(tx, id);
      if (yield* tx.chooseSubscription(document.id, subscribed))
        yield* tx.audit({
          action: "documentSubscriptionChanged",
          entityType: "DocumentSubscription",
          entityId: `${document.id}:${tx.actor.id}`,
          projectId: document.homeProjectId,
          summary: "Changed a document subscription.",
          changes: { subscribed, explicitChoice: true },
        });
      return { documentId: document.id, subscribed, explicitChoice: true };
    }),
  );
}
