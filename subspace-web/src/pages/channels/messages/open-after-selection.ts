import type { RouterHistory } from "@tanstack/react-router";
import type { MouseEvent } from "react";

/** A paragraph can fill the row even where there is no text. */
function onText({ target, clientX, clientY }: MouseEvent) {
  if (!(target instanceof Element)) return false;

  const range = document.createRange();

  for (const child of target.childNodes) {
    if (!(child instanceof Text)) continue;
    range.selectNodeContents(child);

    for (const box of range.getClientRects())
      if (
        clientX >= box.left &&
        clientX <= box.right &&
        clientY >= box.top &&
        clientY <= box.bottom
      )
        return true;
  }

  return false;
}

/**
 * On text a mouse click may be the start of a double-click to copy a
 * word. Moving the channel under the pointer would spoil that selection.
 * Touch and clicks in the rest of the row need no delay.
 */
export function openAfterSelection(
  event: MouseEvent,
  open: () => void,
  history: RouterHistory,
) {
  const { currentTarget, nativeEvent } = event;

  if (
    event.detail === 0 ||
    ("pointerType" in nativeEvent && nativeEvent.pointerType !== "mouse") ||
    !onText(event)
  ) {
    open();

    return;
  }

  const pending = new AbortController();
  const options = { capture: true, signal: pending.signal };

  const cancel = () => {
    clearTimeout(timer);
    pending.abort();
    unsubscribe();
  };

  const unsubscribe = history.subscribe(cancel);

  const timer = globalThis.setTimeout(() => {
    cancel();

    if (
      currentTarget.isConnected &&
      document.getSelection()?.isCollapsed !== false
    )
      open();
  }, 500);

  document.addEventListener("pointerdown", cancel, options);
  document.addEventListener("keydown", cancel, options);
}
