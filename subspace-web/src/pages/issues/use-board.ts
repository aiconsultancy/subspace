import { useMemo, useState } from "react";

import { buildBoard, moveTargets } from "./board.ts";
import { useBoardMoves } from "./use-board-moves.ts";

import type { ListControls } from "./use-list-controls.ts";
import type { ProjectIssues } from "./use-project-issues.ts";
import type {
  IssueSummary,
  StateSummary,
} from "@/integrations/issues/types.ts";

/**
 * The project issues page's board, from the same rows as its list: the
 * columns, the Closed strip's toggle, moves, what to say when no card
 * shows, and New issue from a column.
 */
export function useBoard(page: ProjectIssues, controls: ListControls) {
  const [showClosed, setShowClosed] = useState(false);
  const moves = useBoardMoves();
  const { items, parents } = page.list;
  const { view, states, canCreate } = page;
  const showSubIssues = controls.subIssues;

  const board = useMemo(
    () =>
      items === undefined
        ? undefined
        : buildBoard(items, {
            view,
            showSubIssues,
            showClosed,
            states,
            parents,
          }),
    [items, view, showSubIssues, showClosed, states, parents],
  );

  let empty: string | null = null;

  // Folded closed matches count: the Closed strip shows them.
  if (board?.matches === 0)
    empty = page.filtered
      ? `No ${page.trackersOnly ? "trackers" : "issues"} match. Try other words or clear the filters.`
      : page.emptyText;

  return {
    /** Undefined until the list has answered for this project. */
    board,
    showClosed,
    handleToggleClosed: () => {
      setShowClosed(!showClosed);
    },
    moves,
    /** What to say when no card shows, or null when some do. */
    empty,
    /** The states a card may move to; none where the person can't change issues. */
    targetsFor: (issue: IssueSummary) =>
      canCreate ? moveTargets(issue, states ?? []) : [],
    /** Opens New issue in a column's state; null where the person can't create. */
    handleCreate:
      canCreate && !page.trackersOnly
        ? (state: StateSummary) => {
            controls.handleCreateIn(state.id);
          }
        : null,
  };
}
