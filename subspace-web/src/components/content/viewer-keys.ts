/** The sheet view, whose tabs and grid keep the arrow keys for themselves. */
const SHEET_VIEW_SELECTOR = "[data-sheet-view]";

/** Marks a Markdown table or code block, which the arrow keys scroll sideways. */
export const SCROLLS_ATTRIBUTE = "data-scrolls";

/** True when the focus is in a Markdown table or code block wider than its box. */
function inScrollingBlock(target: Element | null) {
  const block = target?.closest(`[${SCROLLS_ATTRIBUTE}]`) ?? null;

  // Ignore a one-pixel difference caused by layout rounding.
  return block !== null && block.scrollWidth - block.clientWidth > 1;
}

/**
 * Which keys the viewer acts on. Arrows move between items unless a
 * modifier is held, the focus is in a field, in the sheet view (its tabs
 * and grid use the arrows), in a Markdown table or code block that scrolls
 * sideways, or on a zoomed image (the arrows scroll them).
 */

export type ViewerKeyAction =
  | "fit"
  | "next"
  | "previous"
  | "zoom-in"
  | "zoom-out";

function isEditable(target: Element | null) {
  if (target === null) return false;

  return (
    target.closest("input, textarea, select, [contenteditable]") !== null &&
    target.closest('[contenteditable="false"]') === null
  );
}

export function viewerKeyAction(
  event: Pick<
    KeyboardEvent,
    "altKey" | "ctrlKey" | "key" | "metaKey" | "shiftKey"
  >,
  target: Element | null,
  image: boolean,
): ViewerKeyAction | null {
  if (event.altKey || event.ctrlKey || event.metaKey || isEditable(target))
    return null;

  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    if (
      event.shiftKey ||
      (target?.closest(SHEET_VIEW_SELECTOR) ?? null) !== null ||
      inScrollingBlock(target) ||
      (target?.closest("[data-zoomed]") ?? null) !== null
    )
      return null;

    return event.key === "ArrowLeft" ? "previous" : "next";
  }

  if (!image) return null;

  if (event.key === "+" || event.key === "=") return "zoom-in";

  if (event.key === "-") return "zoom-out";

  return event.key === "0" ? "fit" : null;
}
