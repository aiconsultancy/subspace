import {
  useCommentChoice,
  useTargetComment,
} from "@/lib/hooks/use-comment-anchor.ts";

export type CommentFilter = "all" | "people" | "agents";

type AuthorKind = "human" | "agent";

const defaultCommentFilter: CommentFilter = "all";

export const commentFilters: readonly {
  readonly id: CommentFilter;
  readonly label: string;
}[] = [
  { id: "all", label: "All" },
  { id: "people", label: "People" },
  { id: "agents", label: "Agents" },
];

export function showsAuthor(filter: CommentFilter, kind: AuthorKind) {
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

/** Opening a new link reveals its thread even if the previous filter hid that author. */
export function useCommentFilter() {
  const target = useTargetComment();

  const [selection, handleFilterChange] =
    useCommentChoice<CommentFilter>(target);

  const filter = selection ?? defaultCommentFilter;

  return {
    target,
    filter,
    handleFilterChange,
    handlePosted: (kind: AuthorKind) => {
      handleFilterChange(filterShowing(filter, kind));
    },
  };
}
