/**
 * Whose comments the Activity panel shows. It opens on people's: agents
 * often post many progress notes, and a person's question or decision
 * should not be lost among them.
 */
import type { Thread } from "@/integrations/issues/api.ts";

export type CommentFilter = "all" | "people" | "agents";

export const defaultCommentFilter: CommentFilter = "people";

export const commentFilters: readonly {
  readonly id: CommentFilter;
  readonly label: string;
}[] = [
  { id: "all", label: "All" },
  { id: "people", label: "People" },
  { id: "agents", label: "Agents" },
];

/**
 * True when someone of the filter's kind wrote in the thread. A thread is
 * kept whole, so an agent's answer to a person's question stays with it.
 */
function shows(thread: Thread, filter: CommentFilter) {
  if (filter === "all") return true;

  const kind = filter === "people" ? "human" : "agent";

  return [thread.root, ...thread.replies].some(
    (comment) => comment.actualAuthor.kind === kind,
  );
}

/** The threads a filter shows, in their order. */
export function filterThreads(
  threads: readonly Thread[],
  filter: CommentFilter,
) {
  return threads.filter((thread) => shows(thread, filter));
}
