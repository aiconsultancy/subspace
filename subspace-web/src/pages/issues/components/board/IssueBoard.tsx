import { useMemo, useState } from "react";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { buildBoard, moveTargets } from "@/pages/issues/board.ts";
import { useBoardMoves } from "@/pages/issues/use-board-moves.ts";

import { BoardColumns } from "./BoardColumns.tsx";
import { BoardNotes } from "./BoardNotes.tsx";
import { ClosedStrip } from "./ClosedStrip.tsx";

import type { BoardOptions } from "@/pages/issues/board.ts";
import type {
  IssueSummary,
  StateSummary,
} from "@/integrations/issues/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

export interface IssueBoardProps {
  /** The list's rows, or undefined before the first answer. */
  readonly items: readonly IssueSummary[] | undefined;
  readonly parents: NonNullable<BoardOptions["parents"]>;
  /** The project's workflow; undefined while it loads or after a failure. */
  readonly states: BoardOptions["states"];
  readonly statesLoading: boolean;
  readonly view: BoardOptions["view"];
  readonly showSubIssues: boolean;
  readonly onShowSubIssues: () => void;
  /** The failure when there are no rows to show. */
  readonly error: ApiError | null;
  readonly refreshFailed: boolean;
  /** A search or filter narrows the list. */
  readonly filtered: boolean;
  /** What to say when the view holds nothing and nothing is filtered. */
  readonly emptyText: string;
  /** The person may change issues here: cards drag and have a Move menu. */
  readonly canMove: boolean;
  /** Opens New issue in a state; null when the person can't create. */
  readonly onCreate: ((state: StateSummary) => void) | null;
  readonly onRetry: () => void;
}

/**
 * The project's issues as a board: a column per workflow state the view
 * shows, the Closed strip under it, and moving cards between columns by
 * dragging or by each card's Move to… menu. The same rows as the list,
 * grouped by state.
 */
export function IssueBoard(props: IssueBoardProps) {
  const { items, states, view, showSubIssues, parents, canMove } = props;
  const [showClosed, setShowClosed] = useState(false);
  const moves = useBoardMoves();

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

  if (board === undefined && props.error !== null)
    return (
      <ProblemState
        error={props.error}
        what="project"
        onRetry={props.onRetry}
      />
    );

  if (board === undefined || props.statesLoading)
    return <Skeleton variant="cards" count={6} label="Loading the board" />;

  let empty: string | null = null;

  if (board.shown === 0)
    empty = props.filtered
      ? "No issues match. Try other words or clear the filters."
      : props.emptyText;

  return (
    <div className="flex flex-col gap-4">
      <BoardNotes
        refreshFailed={props.refreshFailed}
        notice={moves.notice}
        onDismiss={moves.handleDismiss}
        announcement={moves.announcement}
        hiddenCount={board.hiddenCount}
        onShowSubIssues={props.onShowSubIssues}
        empty={empty}
      />
      <BoardColumns
        columns={board.columns}
        targetsFor={(issue) =>
          canMove ? moveTargets(issue, states ?? []) : []
        }
        onMove={moves.handleMove}
        onCreate={props.onCreate}
      />
      {board.closed.length > 0 ? (
        <ClosedStrip
          closed={board.closed}
          shown={showClosed}
          onToggle={() => {
            setShowClosed(!showClosed);
          }}
        />
      ) : null}
    </div>
  );
}
