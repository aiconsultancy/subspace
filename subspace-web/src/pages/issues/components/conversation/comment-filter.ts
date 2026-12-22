/**
 * Whose comments the Activity panel shows. It opens on people's: agents
 * often post many progress notes, and a person's question or decision
 * should not be lost among them.
 */
import { useTargetComment } from "@/lib/hooks/use-comment-anchor.ts";
import { useState } from "react";

import type { Thread } from "@/integrations/issues/api.ts";
import type { Comment } from "@/integrations/issues/types.ts";

export type CommentFilter = "all" | "people" | "agents";

type AuthorKind = Comment["actualAuthor"]["kind"];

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
  return [thread.root, ...thread.replies].some((comment) =>
    showsAuthor(filter, comment.actualAuthor.kind),
  );
}

function showsAuthor(filter: CommentFilter, kind: AuthorKind) {
  return (
    filter === "all" || filter === (kind === "human" ? "people" : "agents")
  );
}

/**
 * The filter to show a new thread by an author of `kind`: the current one
 * when it shows them, else the one for their kind, so a new comment never
 * vanishes behind the filter.
 */
export function filterShowing(
  filter: CommentFilter,
  kind: AuthorKind,
): CommentFilter {
  if (showsAuthor(filter, kind)) return filter;

  return kind === "human" ? "people" : "agents";
}

/** The threads a filter shows, in their order. */
export function filterThreads(
  threads: readonly Thread[],
  filter: CommentFilter,
) {
  return threads.filter((thread) => shows(thread, filter));
}

/**
 * The Activity panel's choice of whose comments to show, people's at first.
 * After the person posts a comment that the choice would hide, it changes
 * to one that shows the comment.
 */
export function useCommentFilter() {
  const target = useTargetComment();
  const defaultFilter = target === undefined ? defaultCommentFilter : "all";
  const [selection, setSelection] = useState<CommentFilter>();
  const filter = selection ?? defaultFilter;

  return {
    filter,
    handleFilterChange: setSelection,
    handlePosted: (comment: Comment) => {
      setSelection((current) =>
        filterShowing(current ?? defaultFilter, comment.actualAuthor.kind),
      );
    },
  };
}
