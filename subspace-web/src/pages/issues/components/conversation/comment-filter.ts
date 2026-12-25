import { commentFilters, showsAuthor } from "@/lib/hooks/use-comment-filter.ts";
import type { CommentFilter } from "@/lib/hooks/use-comment-filter.ts";
import type { Thread } from "@/integrations/issues/api.ts";

/**
 * True when someone of the filter's kind wrote in the thread. A thread is
 * kept whole, so an agent's answer to a person's question stays with it.
 */
function shows(thread: Thread, filter: CommentFilter) {
  return [thread.root, ...thread.replies].some((comment) =>
    showsAuthor(filter, comment.actualAuthor.kind),
  );
}

/** The threads a filter shows, in their order. */
export function filterThreads(
  threads: readonly Thread[],
  filter: CommentFilter,
) {
  return threads.filter((thread) => shows(thread, filter));
}

export const isStatus = ({ root, replies }: Thread) =>
  root.kind === "status" &&
  (root.deletedAt === null ||
    replies.some((reply) => reply.deletedAt === null));

export function filterChoices(threads: readonly Thread[]) {
  return commentFilters.map((choice) => ({
    ...choice,
    count: filterThreads(threads, choice.id).length,
  }));
}
