import { useCallback, useEffect, useRef, useState } from "react";

import { useHoverCardMode } from "./hover-card-store.ts";

import type { HoverCardStore } from "./hover-card-store.ts";

/** True when the focus came from the keyboard, not a click or tap. */
function focusIsVisible(element: Element) {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

/** The trigger's link took or lost focus (not another control inside it). */
function fromLink(event: Event) {
  return event.target instanceof HTMLAnchorElement;
}

/**
 * Wires a trigger to its family's hover card: the pointer resting on it
 * (not a touch) opens the card, keyboard focus on its link opens it at
 * once, and leaving, a touch or blurring the link closes it. Put
 * `triggerRef` on the trigger's element; `anchor` is populated lazily once
 * this trigger is active so mounting a list of triggers never causes a
 * mount-time state re-render. `cardId` is the family's card element: the
 * pointer moving straight from the trigger onto its card does not count as
 * leaving.
 */
export function useHoverCardTrigger<Sheet extends "sheet">(
  cards: HoverCardStore<Sheet>,
  owner: string,
  cardId: string,
) {
  const mode = useHoverCardMode(cards, owner);
  const anchorRef = useRef<HTMLElement | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (mode !== null) {
      const current = anchorRef.current;

      setAnchor((previous) => (previous === current ? previous : current));
    }
  }, [mode]);

  useEffect(
    () => () => {
      cards.close(owner);
    },
    [cards, owner],
  );

  const triggerRef = useCallback(
    (element: HTMLElement | null) => {
      anchorRef.current = element;

      if (cards.get()?.owner === owner) {
        setAnchor((previous) => (previous === element ? previous : element));
      }

      if (element === null) return;

      function onEnter(event: PointerEvent) {
        if (event.pointerType !== "touch") {
          setAnchor((previous) => (previous === element ? previous : element));
          cards.hover(owner);
        }
      }

      function onLeave(event: PointerEvent) {
        if (event.pointerType === "touch") return;

        // The card is portaled elsewhere: the trigger's own leave fires as
        // the pointer lands on it, after the card's enter has kept it.
        const card = document.querySelector(`#${cardId}`);

        if (
          cards.get()?.owner === owner &&
          event.relatedTarget instanceof Node &&
          card?.contains(event.relatedTarget) === true
        )
          return;

        cards.leave(owner);
      }

      function onDown(event: PointerEvent) {
        if (event.pointerType === "touch") cards.close(owner);
      }

      function onFocusIn(event: FocusEvent) {
        if (
          fromLink(event) &&
          event.target instanceof Element &&
          focusIsVisible(event.target)
        ) {
          setAnchor((previous) => (previous === element ? previous : element));
          cards.focus(owner);
        }
      }

      function onFocusOut(event: FocusEvent) {
        const current = cards.get();

        if (
          fromLink(event) &&
          current?.owner === owner &&
          current.mode === "focus"
        )
          cards.close(owner);
      }

      element.addEventListener("pointerenter", onEnter);
      element.addEventListener("pointerleave", onLeave);
      element.addEventListener("pointerdown", onDown);
      element.addEventListener("focusin", onFocusIn);
      element.addEventListener("focusout", onFocusOut);

      return () => {
        element.removeEventListener("pointerenter", onEnter);
        element.removeEventListener("pointerleave", onLeave);
        element.removeEventListener("pointerdown", onDown);
        element.removeEventListener("focusin", onFocusIn);
        element.removeEventListener("focusout", onFocusOut);
      };
    },
    [cards, owner, cardId],
  );

  return { mode, anchor, triggerRef };
}
