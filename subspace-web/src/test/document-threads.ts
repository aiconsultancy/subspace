/** Threads of a document's comments, for tests that need no page. */
import { people, personOf } from "@/mocks/fixtures/people.ts";

import type { DocumentComment } from "@/integrations/documents/comments.ts";

/** A comment that says its own ID. */
export function comment(id: string, changes: Partial<DocumentComment> = {}) {
  return {
    id,
    documentId: "document",
    parentCommentId: null,
    passage: null,
    body: id,
    version: 1,
    actualAuthor: personOf(people.ada),
    createdAt: "2026-12-01T09:00:00Z",
    editedAt: null,
    deletedAt: null,
    resolved: false,
    resolvedBy: null,
    resolvedAt: null,
    hasReplies: false,
    replyCount: 0,
    mentions: [],
    ...changes,
  } satisfies DocumentComment;
}

/** A thread as it is read. */
export const thread = (
  root: DocumentComment,
  replies: readonly DocumentComment[] = [],
) => ({ root, replies, more: false });
