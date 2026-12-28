import { cn } from "cn";
import { useId } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { StateIcon } from "@/components/patterns/StateIcon.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { DragEvent, ReactNode } from "react";
import type { BoardColumnModel } from "@/pages/issues/board.ts";

export interface BoardColumnProps {
  readonly column: BoardColumnModel;
  /** The card being dragged may be dropped here. */
  readonly accepts: boolean;
  /** The dragged card is over this column. */
  readonly over: boolean;
  /** Opens New issue in this state; null hides the + button. */
  readonly onCreate: (() => void) | null;
  readonly onDragOver: () => void;
  readonly onDragLeave: () => void;
  readonly onDrop: () => void;
  readonly children: ReactNode;
}

/**
 * One workflow state's column: icon, name, count and +, then its cards.
 * While a card that may move here is dragged over it, the whole column is
 * outlined and tinted as the drop target.
 */
export function BoardColumn({
  column,
  accepts,
  over,
  onCreate,
  onDragOver,
  onDragLeave,
  onDrop,
  children,
}: BoardColumnProps) {
  const headingId = useId();
  const { state, cards } = column;

  return (
    <div
      onDragOver={(event: DragEvent) => {
        if (!accepts) return;

        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        onDragOver();
      }}
      onDragLeave={(event: DragEvent) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        )
          return;

        onDragLeave();
      }}
      onDrop={(event: DragEvent) => {
        if (!accepts) return;

        event.preventDefault();
        onDrop();
      }}
      // Where a phone's row of columns stops.
      style={{ scrollSnapAlign: "start" }}
      className={cn(
        "min-w-0 rounded-xl border border-line bg-pane p-2 transition-colors",
        // The whole column marks where a dragged card lands.
        over && "border-dashed border-primary bg-select",
      )}
    >
      <section aria-labelledby={headingId} className="flex flex-col gap-2">
        <div className="flex min-h-7 items-center gap-2 px-1">
          <span aria-hidden="true" className="flex">
            <StateIcon type={state.type} name={state.name} />
          </span>
          <h2
            id={headingId}
            // Takes focus when a card moved from its menu leaves the view.
            tabIndex={-1}
            data-column={state.id}
            className="min-w-0 text-[13px] font-semibold text-strong wrap-anywhere"
          >
            {state.name}
          </h2>
          <span className="text-[13px] text-muted-foreground tabular-nums">
            {cards.length}
            <span className="sr-only">
              {cards.length === 1 ? " issue" : " issues"}
            </span>
          </span>
          {onCreate ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`New issue in ${state.name}`}
              onClick={onCreate}
              className="ml-auto text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring pointer-coarse:size-10"
            >
              <Icon name="plus" size={16} />
            </Button>
          ) : null}
        </div>
        {cards.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line px-2.5 py-3 text-center text-xs text-muted-foreground">
            No issues
          </p>
        ) : (
          <ul
            aria-labelledby={headingId}
            className="m-0 flex list-none flex-col gap-2 p-0"
          >
            {children}
          </ul>
        )}
      </section>
    </div>
  );
}
