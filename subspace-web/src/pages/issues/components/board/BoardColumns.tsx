import { useState } from "react";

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

/**
 * The columns, sharing the width: as many to a row as fit at 11.5rem or
 * more, wrapping onto more rows in a narrower window and one to a row on
 * a phone, so the board never scrolls sideways. Holds the drag: which
 * card is dragged and which column it is over.
 */
export function BoardColumns({
  columns,
  targetsFor,
  pending,
  onMove,
  onCreate,
}: BoardColumnsProps) {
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
      // As many columns to a row as fit at 11.5rem or more. Below 640px the
      // minimum becomes huge, so a phone shows one column to a row.
      style={{
        gridTemplateColumns:
          "repeat(auto-fit, minmax(min(100%, max(11.5rem, (640px - 100vw) * 1000)), 1fr))",
      }}
      className="grid items-start gap-3"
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
