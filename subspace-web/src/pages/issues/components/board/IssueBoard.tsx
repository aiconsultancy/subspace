import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { HiddenNote } from "@/pages/issues/components/list/HiddenNote.tsx";
import { useBoard } from "@/pages/issues/use-board.ts";

import { BoardColumns } from "./BoardColumns.tsx";
import { ClosedStrip } from "./ClosedStrip.tsx";
import { MoveNotice } from "./MoveNotice.tsx";

import type { ListControls } from "@/pages/issues/use-list-controls.ts";
import type { ProjectIssues } from "@/pages/issues/use-project-issues.ts";

export interface IssueBoardProps {
  readonly page: ProjectIssues;
  readonly controls: ListControls;
}

/**
 * The project's issues as a board: a column per workflow state the view
 * shows, the Closed strip under it, and moving cards between columns by
 * dragging or by each card's Move to… menu. The same rows as the list,
 * grouped by state.
 */
export function IssueBoard({ page, controls }: IssueBoardProps) {
  const { board, moves, empty, ...view } = useBoard(page, controls);

  if (board === undefined && page.list.error !== null)
    return (
      <ProblemState
        error={page.list.error}
        what="project"
        onRetry={page.handleRetry}
      />
    );

  if (board === undefined || page.statesLoading)
    return <Skeleton variant="cards" count={6} label="Loading the board" />;

  return (
    <div className="flex flex-col gap-4">
      <RefreshNotice failed={page.list.refreshFailed} />
      {moves.notice ? (
        <MoveNotice notice={moves.notice} onDismiss={moves.handleDismiss} />
      ) : null}
      <p aria-live="polite" className="sr-only">
        {moves.announcement}
      </p>
      {board.hiddenCount > 0 ? (
        <HiddenNote
          count={board.hiddenCount}
          onShow={() => {
            controls.setSubIssues(true);
          }}
        />
      ) : null}
      {empty === null ? null : (
        <output className="text-[13px] text-muted-foreground">{empty}</output>
      )}
      <BoardColumns
        columns={board.columns}
        targetsFor={view.targetsFor}
        pending={moves.pending}
        onMove={moves.handleMove}
        onCreate={view.handleCreate}
      />
      {board.closed.length > 0 ? (
        <ClosedStrip
          closed={board.closed}
          shown={view.showClosed}
          onToggle={view.handleToggleClosed}
        />
      ) : null}
    </div>
  );
}
