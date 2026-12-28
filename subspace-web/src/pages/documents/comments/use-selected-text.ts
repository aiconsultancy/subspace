import { useEffect, useState } from "react";

import { selectedText } from "./selected-text.ts";

import type { RefObject } from "react";
import type { SelectedText } from "./selected-text.ts";

/**
 * What the person has selected in `text`, by mouse, touch or keyboard, once
 * the mouse button is up. A press on `offer`, the button that acts on it,
 * keeps it: a touch clears the selection before the button hears of the press.
 */
export function useSelectedText(
  text: RefObject<HTMLElement | null>,
  offer: RefObject<HTMLElement | null>,
) {
  const [selected, setSelected] = useState<SelectedText | null>(null);

  useEffect(() => {
    let dragging = false;
    let pressing = false;

    const read = () => {
      if (!dragging && !pressing)
        setSelected(
          text.current && selectedText(text.current, document.getSelection()),
        );
    };

    const handleDown = ({ target, pointerType }: PointerEvent) => {
      pressing =
        target instanceof Node && offer.current?.contains(target) === true;
      dragging = !pressing && pointerType === "mouse";
    };

    const handleUp = () => {
      if (!dragging) return;

      dragging = false;
      read();
    };

    document.addEventListener("selectionchange", read);
    document.addEventListener("pointerdown", handleDown);
    document.addEventListener("pointerup", handleUp);
    document.addEventListener("pointercancel", handleUp);

    return () => {
      document.removeEventListener("selectionchange", read);
      document.removeEventListener("pointerdown", handleDown);
      document.removeEventListener("pointerup", handleUp);
      document.removeEventListener("pointercancel", handleUp);
    };
  }, [text, offer]);

  return [
    selected,
    () => {
      setSelected(null);
    },
  ] as const;
}
