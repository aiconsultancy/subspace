import { useState } from "react";

import { usePhone } from "@/lib/hooks/use-phone.ts";
import { canMoveTo } from "@/pages/issues/board.ts";
import { usePreviewHold } from "@/pages/issues/components/preview/use-preview-hold.ts";

import { BoardCard } from "./BoardCard.tsx";
import { BoardColumn } from "./BoardColumn.tsx";
import { useMoveFocus } from "./use-move-focus.ts";

import type {
  IssueSummary,
  StateSummary,
} from "@/integrations/issues/types.ts";
import type { BoardColumnModel } from "@/pages/issues/board.ts";

export interface BoardColumnsProps {
  readonly columns: readonly BoardColumnModel[];
  /** The states an issue may move to; empty for no move controls. */
  readonly targetsFor: (issue: IssueSummary) => readonly StateSummary[];
  /** Cards whose move has not settled: they neither drag nor open their menu. */
  readonly pending: ReadonlySet<string>;
  readonly onMove: (issue: IssueSummary, state: StateSummary) => void;
  readonly onCreate: ((state: StateSummary) => void) | null;
}

const wrapped = {
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr))",
};

/** One row, out to the window's edges, that stops at each column. */
const swiped = {
  gridAutoFlow: "column",
  gridAutoColumns: "86%",
  overflowX: "auto",
  scrollSnapType: "x mandatory",
  scrollPaddingInline: "1rem",
  marginInline: "-1rem",
  padding: "0 1rem 0.5rem",
} as const;

/**
 * The columns, sharing the width: as many to a row as fit at 11.5rem or
 * more, wrapping onto more rows in a narrower window. On a phone they are
 * one row to swipe, the next column's edge in view. Holds the drag: which
 * card is dragged and which column it is over.
 */
export function BoardColumns({
  columns,
  targetsFor,
  pending,
  onMove,
  onCreate,
}: BoardColumnsProps) {
  const phone = usePhone();
  const [dragged, setDragged] = useState<IssueSummary | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [menuHost, setMenuHost] = useState<HTMLDivElement | null>(null);
  const moveFocus = useMoveFocus(menuHost, columns);

  // No preview opens while a card is dragged.
  usePreviewHold(dragged !== null);

  const endDrag = () => {
    setDragged(null);
    setOver(null);
  };

  return (
    <div
      ref={setMenuHost}
      // Inline, as only the board has these. `relative` keeps text for screen
      // readers inside what scrolls.
      style={phone ? swiped : wrapped}
      className="relative grid items-start gap-3"
    >
      {columns.map((column) => {
        const { state } = column;
        const accepts = dragged !== null && canMoveTo(dragged, state);

        return (
          <BoardColumn
            key={state.id}
            column={column}
            accepts={accepts}
            over={accepts && over === state.id}
            onCreate={
              // New work starts only in the workflow's open states.
              onCreate && column.creatable
                ? () => {
                    onCreate(state);
                  }
                : null
            }
            onDragOver={() => {
              if (over !== state.id) setOver(state.id);
            }}
            onDragLeave={() => {
              if (over === state.id) setOver(null);
            }}
            onDrop={() => {
              if (dragged) onMove(dragged, state);

              endDrag();
            }}
          >
            {column.cards.map((card) => (
              <BoardCard
                key={card.issue.id}
                card={card}
                targets={targetsFor(card.issue)}
                dragging={dragged?.id === card.issue.id}
                busy={pending.has(card.issue.id)}
                menuContainer={menuHost}
                onMove={(target) => {
                  moveFocus.follow({
                    id: card.issue.id,
                    from: card.issue.state.id,
                    to: target.id,
                  });
                  onMove(card.issue, target);
                }}
                onDragStart={() => {
                  moveFocus.stop();
                  setDragged(card.issue);
                }}
                onDragEnd={endDrag}
              />
            ))}
          </BoardColumn>
        );
      })}
    </div>
  );
}
