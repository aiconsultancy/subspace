import { notifyManager } from "@tanstack/react-query";
import { useState } from "react";

import { useFavouriteChange } from "@/pages/documents/use-favourite-change.ts";

import type { DragEvent } from "react";
import type {
  Favourite,
  FavouriteChange,
} from "@/integrations/documents/favourites.ts";

/** The gap between rows that is nearest to this height: 0 is above the first. */
function gapAt(section: Element, y: number) {
  const rows = [...section.querySelectorAll("li")];

  const below = rows.findIndex((row) => {
    const { top, height } = row.getBoundingClientRect();

    return y < top + height / 2;
  });

  return below === -1 ? rows.length : below;
}

/** The change that puts a favourite into a gap, or null when it is beside it already. */
function moveInto(
  items: readonly Favourite[],
  document: Favourite,
  gap: number,
): FavouriteChange | null {
  const from = items.findIndex(({ id }) => id === document.id);
  const next = items[gap];

  if (from === -1 || gap === from || gap === from + 1) return null;

  return {
    document,
    action: "move",
    position: next ? { before: next.id } : { at: "last" },
  };
}

/** Puts the favourites in another order, with the pointer or from a row's menu. */
export function useFavouriteOrder(items: readonly Favourite[]) {
  const change = useFavouriteChange();
  const [section, setSection] = useState<HTMLElement | null>(null);
  const [dragged, setDragged] = useState<Favourite | null>(null);
  const [gap, setGap] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const stop = () => {
    setDragged(null);
    setGap(null);
  };

  return {
    section,
    setSection,
    announcement,
    /** The row being dragged, and the gap that it would go into. */
    dragged: dragged?.id,
    gap,
    handleDragStart: (event: DragEvent, favourite: Favourite) => {
      event.dataTransfer.effectAllowed = "move";
      // Firefox drags only with data. As text, Safari would write it into a
      // text box that the row is dropped on.
      event.dataTransfer.setData(
        "application/x-subspace-favourite",
        favourite.id,
      );
      setDragged(favourite);
    },
    handleDragOver: (event: DragEvent) => {
      if (!dragged || !section) return;

      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setGap(gapAt(section, event.clientY));
    },
    handleDragLeave: ({ currentTarget, relatedTarget }: DragEvent) => {
      // From one row to another it stays in the section.
      if (!(
        relatedTarget instanceof Node && currentTarget.contains(relatedTarget)
      ))
        setGap(null);
    },
    handleDrop: (event: DragEvent) => {
      if (!dragged || !section) return;

      event.preventDefault();

      const move = moveInto(items, dragged, gapAt(section, event.clientY));

      if (move) change(move);

      stop();
    },
    handleDragEnd: stop,
    handleMove: (favourite: Favourite, direction: "up" | "down") => {
      const { id, title } = favourite;
      const from = items.findIndex((item) => item.id === id);

      const move = moveInto(
        items,
        favourite,
        direction === "up" ? from - 1 : from + 2,
      );

      if (!move) return;

      setAnnouncement("");
      change(move, {
        onSuccess: () => {
          setAnnouncement(`“${title}” moved ${direction}.`);
        },
        // The browser drops the focus of a row that moves, there or back.
        // This runs once the rows are on screen in their order.
        onSettled: () => {
          notifyManager.schedule(() => {
            if (document.activeElement === document.body)
              section
                ?.querySelector<HTMLElement>(`[data-actions-for="${id}"]`)
                ?.focus();
          });
        },
      });
    },
  };
}
