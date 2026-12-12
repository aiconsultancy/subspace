import { useEffect, useLayoutEffect, useState } from "react";

import { canMoveTo, isFoldedType } from "@/pages/issues/board.ts";
import { usePreviewHold } from "@/pages/issues/components/preview/use-preview-hold.ts";

import { BoardCard } from "./BoardCard.tsx";
import { BoardColumn } from "./BoardColumn.tsx";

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

/** A card moved from its Move menu: focus follows it. */
interface MenuMove {
  readonly id: string;
  readonly from: string;
  readonly to: string;
}

/**
 * Focuses the moved card's Move button where it is now; if the card has
 * left the view, the heading of the column it went to (else came from).
 */
function focusMoved(board: HTMLElement, move: MenuMove, shown: boolean) {
  const find = (selector: string) => board.querySelector<HTMLElement>(selector);

  const target = shown
    ? find(`[data-move-for="${move.id}"]`)
    : (find(`[data-column="${move.to}"]`) ??
      find(`[data-column="${move.from}"]`));

  target?.focus();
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
  const [menuMove, setMenuMove] = useState<MenuMove | null>(null);

  // A card moved from its menu remounts in its new column (again if the
  // move fails, and moves when the list is read again), taking focus with
  // it: put focus back on the card, until the person acts elsewhere.
  useLayoutEffect(() => {
    if (menuMove === null || menuHost === null) return;

    const active = document.activeElement;

    const shown = columns.some((column) =>
      column.cards.some((card) => card.issue.id === menuMove.id),
    );

    if (active === null || active === document.body)
      focusMoved(menuHost, menuMove, shown);
  }, [menuMove, columns, menuHost]);

  useEffect(() => {
    if (menuMove === null || menuHost === null) return;

    const followed = menuMove.id;

    // Focus the board put back on the card or a heading keeps following.
    function isFollowing(target: EventTarget | null) {
      return (
        target instanceof HTMLElement &&
        (target.dataset["moveFor"] === followed ||
          Object.hasOwn(target.dataset, "column"))
      );
    }

    function stopFollowing(event: Event) {
      if (event.type === "pointerdown" || !isFollowing(event.target))
        setMenuMove(null);
    }

    document.addEventListener("pointerdown", stopFollowing, true);
    document.addEventListener("focusin", stopFollowing);

    return () => {
      document.removeEventListener("pointerdown", stopFollowing, true);
      document.removeEventListener("focusin", stopFollowing);
    };
  }, [menuMove, menuHost]);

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
              // New work does not start closed.
              onCreate && !isFoldedType(state.type)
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
                  setMenuMove({
                    id: card.issue.id,
                    from: card.issue.state.id,
                    to: target.id,
                  });
                  onMove(card.issue, target);
                }}
                onDragStart={() => {
                  setMenuMove(null);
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
