import { useEffect, useLayoutEffect, useState } from "react";

import type { BoardColumnModel } from "@/pages/issues/board.ts";

/** A card moved from its Move menu: focus follows it. */
export interface MenuMove {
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
    ? find(`[data-actions-for="${move.id}"]`)
    : (find(`[data-column="${move.to}"]`) ??
      find(`[data-column="${move.from}"]`));

  target?.focus();
}

/**
 * Keeps keyboard focus on a card moved from its Move menu. The card
 * remounts in its new column (again if the move fails, and moves when the
 * list is read again), taking focus with it; while followed, focus that
 * fell to the page goes back to the card, until the person acts elsewhere.
 */
export function useMoveFocus(
  board: HTMLElement | null,
  columns: readonly BoardColumnModel[],
) {
  const [followed, setFollowed] = useState<MenuMove | null>(null);

  useLayoutEffect(() => {
    if (followed === null || board === null) return;

    const active = document.activeElement;

    const shown = columns.some((column) =>
      column.cards.some((card) => card.issue.id === followed.id),
    );

    if (active === null || active === document.body)
      focusMoved(board, followed, shown);
  }, [followed, columns, board]);

  useEffect(() => {
    if (followed === null) return;

    // Focus put back on the card or a heading keeps following.
    function isFollowing(target: EventTarget | null) {
      return (
        target instanceof HTMLElement &&
        (target.dataset["actionsFor"] === followed?.id ||
          Object.hasOwn(target.dataset, "column"))
      );
    }

    function stopFollowing(event: Event) {
      if (event.type === "pointerdown" || !isFollowing(event.target))
        setFollowed(null);
    }

    document.addEventListener("pointerdown", stopFollowing, true);
    document.addEventListener("focusin", stopFollowing);

    return () => {
      document.removeEventListener("pointerdown", stopFollowing, true);
      document.removeEventListener("focusin", stopFollowing);
    };
  }, [followed]);

  return {
    /** Follows a card moved from its menu. */
    follow: setFollowed,
    /** Stops following, as a drag starts. */
    stop: () => {
      setFollowed(null);
    },
  };
}
