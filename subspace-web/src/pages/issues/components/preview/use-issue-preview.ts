import { useEffect, useState } from "react";

import {
  PREVIEW_ID,
  closePreview,
  focusPreview,
  hoverPreview,
  leavePreview,
  useOpenPreview,
} from "./preview-store.ts";

import type { FocusEvent, PointerEvent } from "react";

/** True when the focus came from the keyboard, not a click or tap. */
function focusIsVisible(element: Element) {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

/** The card's own link; the preview's events reach the card's handlers too. */
function isCardLink(event: FocusEvent, anchor: HTMLElement | null) {
  return (
    event.target instanceof HTMLAnchorElement &&
    anchor?.contains(event.target) === true
  );
}

/**
 * Wires a card or row to the issue preview: the pointer resting on it
 * (not a touch) opens the preview after a delay, keyboard focus on its
 * link opens it at once, and leaving or blurring closes it. Put
 * `setAnchor` (as `ref`) and the handlers on the card's element, and `describedBy` on its link.
 */
export function useIssuePreview(owner: string) {
  const open = useOpenPreview();
  const mode = open?.owner === owner ? open.mode : null;
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  useEffect(
    () => () => {
      closePreview(owner);
    },
    [owner],
  );

  return {
    mode,
    /** The card's element, once mounted. */
    anchor,
    /** Give it to the card's element as its `ref`. */
    setAnchor,
    describedBy: mode === null ? undefined : PREVIEW_ID,
    handlePointerEnter: (event: PointerEvent) => {
      if (event.pointerType !== "touch") hoverPreview(owner);
    },
    handlePointerLeave: (event: PointerEvent) => {
      if (event.pointerType !== "touch") leavePreview(owner);
    },
    handlePointerDown: (event: PointerEvent) => {
      if (event.pointerType === "touch") closePreview(owner);
    },
    handleFocus: (event: FocusEvent) => {
      if (
        isCardLink(event, anchor) &&
        event.target instanceof Element &&
        focusIsVisible(event.target)
      )
        focusPreview(owner);
    },
    handleBlur: (event: FocusEvent) => {
      if (mode === "focus" && isCardLink(event, anchor)) closePreview(owner);
    },
  };
}

export type IssuePreviewTrigger = ReturnType<typeof useIssuePreview>;
