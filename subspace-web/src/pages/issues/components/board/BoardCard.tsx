import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { TrackerChip } from "@/pages/issues/components/list/TrackerChip.tsx";
import { PreviewFloat } from "@/pages/issues/components/preview/PreviewFloat.tsx";
import { useIssuePreview } from "@/pages/issues/components/preview/use-issue-preview.ts";

import { CardDetails } from "./CardDetails.tsx";
import { MoveMenu } from "./MoveMenu.tsx";

import type { DragEvent } from "react";
import type { StateSummary } from "@/integrations/issues/types.ts";
import type { BoardCardModel } from "@/pages/issues/board.ts";

export interface BoardCardProps {
  readonly card: BoardCardModel;
  /** The states it may move to; empty for no move controls. */
  readonly targets: readonly StateSummary[];
  /** This card is being dragged. */
  readonly dragging: boolean;
  /** Where the Move menu renders. */
  readonly menuContainer: Element | null;
  readonly onMove: (state: StateSummary) => void;
  readonly onDragStart: () => void;
  readonly onDragEnd: () => void;
}

/**
 * One issue on the board: key (and Tracker), title, then the details. The
 * whole card opens the issue, and resting on it or focusing it opens the
 * preview. Where the person may move it, it drags to another column and
 * has a Move to… menu.
 */
export function BoardCard({
  card,
  targets,
  dragging,
  menuContainer,
  onMove,
  onDragStart,
  onDragEnd,
}: BoardCardProps) {
  const { issue } = card;
  const owner = `card-${issue.id}`;

  const {
    mode,
    anchor,
    setAnchor,
    describedBy,
    handlePointerEnter,
    handlePointerLeave,
    handlePointerDown,
    handleFocus,
    handleBlur,
  } = useIssuePreview(owner);

  const movable = targets.length > 0;

  return (
    <li className="min-w-0">
      <div
        ref={setAnchor}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerDown={handlePointerDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
        draggable={movable}
        onDragStart={(event: DragEvent) => {
          event.dataTransfer.effectAllowed = "move";
          // The key, so a drop outside the board reads as text.
          event.dataTransfer.setData("text/plain", issue.identifier);
          onDragStart();
        }}
        onDragEnd={onDragEnd}
        className={cn(
          "relative flex min-w-0 flex-col gap-1.5 rounded-lg border border-line bg-popover px-2.5 py-2 text-popover-foreground hover:border-muted-foreground/50 has-[a[data-row-link]:focus-visible]:-outline-offset-2 has-[a[data-row-link]:focus-visible]:outline-2 has-[a[data-row-link]:focus-visible]:outline-solid has-[a[data-row-link]:focus-visible]:outline-ring",
          movable && "cursor-grab",
          dragging && "opacity-55",
        )}
      >
        <div className="flex min-w-0 items-start gap-1.5">
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1 font-mono text-xs text-muted-foreground tabular-nums">
            <span className="wrap-anywhere">{issue.identifier}</span>
            {issue.type === "tracker" ? <TrackerChip /> : null}
          </span>
          {movable ? (
            <MoveMenu
              issue={issue}
              targets={targets}
              container={menuContainer}
              onMove={onMove}
            />
          ) : null}
        </div>
        <Link
          to="/issues/$issueKey"
          params={{ issueKey: issue.identifier }}
          draggable={false}
          data-row-link
          aria-describedby={describedBy}
          className={cn(
            "text-[13px] leading-snug font-medium wrap-anywhere outline-none after:absolute after:inset-0",
            card.done ? "text-muted-foreground" : "text-strong",
          )}
        >
          <span className="sr-only">{`${issue.identifier}: `}</span>
          {issue.title}
        </Link>
        <CardDetails card={card} />
        {mode === null ? null : (
          <PreviewFloat
            owner={owner}
            mode={mode}
            issue={issue}
            parent={card.parent}
            anchor={anchor}
          />
        )}
      </div>
    </li>
  );
}
