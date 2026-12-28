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
    // What a press that has not ended began on.
    let pressed: "offer" | "text" | null = null;

    const read = () => {
      if (pressed === null)
        setSelected(
          text.current && selectedText(text.current, document.getSelection()),
        );
    };

    const isOffer = (target: EventTarget | null) =>
      target instanceof Node && offer.current?.contains(target) === true;

    const handleDown = ({ target, pointerType }: PointerEvent) => {
      if (isOffer(target)) pressed = "offer";
      else pressed = pointerType === "mouse" ? "text" : null;
    };

    // The browser may tell of the last keys of a selection only after the Tab
    // that leads to the offer.
    const handleFocus = ({ target }: FocusEvent) => {
      if (isOffer(target)) read();
    };

    const handleUp = () => {
      if (pressed !== "text") return;

      pressed = null;
      read();
    };

    // A press on the offer ends with its click.
    const handleEnd = () => {
      pressed = null;
    };

    const events = new AbortController();
    const { signal } = events;

    document.addEventListener("selectionchange", read, { signal });
    document.addEventListener("focusin", handleFocus, { signal });
    document.addEventListener("pointerdown", handleDown, { signal });
    document.addEventListener("pointerup", handleUp, { signal });
    document.addEventListener("pointercancel", handleEnd, { signal });
    document.addEventListener("click", handleEnd, { signal });

    return () => {
      events.abort();
    };
  }, [text, offer]);

  return [
    selected,
    () => {
      setSelected(null);
    },
  ] as const;
}
