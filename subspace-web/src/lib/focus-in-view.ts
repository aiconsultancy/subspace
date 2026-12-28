/**
 * Whether an element is in a column that stays on the screen while the page
 * scrolls. The column's own scrolling would not tell: a box around a wide
 * table, which scrolls sideways, computes to the same `overflow-y`.
 */
export function staysInPlace({ parentElement }: Element): boolean {
  return (
    parentElement !== null &&
    (getComputedStyle(parentElement).position === "sticky" ||
      staysInPlace(parentElement))
  );
}

/**
 * Focuses an element, by default in the middle of the screen. In a column
 * that stays in place, only the column scrolls.
 */
export function focusInView(
  element: HTMLElement,
  block: ScrollLogicalPosition = "center",
) {
  const { scrollX, scrollY } = globalThis;

  element.focus({ preventScroll: true });

  if (!("scrollIntoView" in element)) return;

  element.scrollIntoView({ block });

  if (staysInPlace(element)) globalThis.scrollTo(scrollX, scrollY);
}

/** A ref for what would go unnoticed outside the part on screen. The tests' DOM can't scroll. */
export function showInView(element: HTMLElement | null) {
  if (element && "scrollIntoView" in element)
    element.scrollIntoView({ block: "nearest" });
}
