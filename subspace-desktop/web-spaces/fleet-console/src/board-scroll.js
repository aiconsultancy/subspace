// Movies and Business tiers can be taller than the stage, so they scroll
// up and down (never sideways). Each tier keeps its own offset while the
// universe stays the same. The wheel, the arrow, page, Home and End keys on
// the stage, and focusing an inspector row whose card is out of view move
// it. Pure state that owns the clamping: the scene says how much room each
// tier has to scroll (its height less the board's view) and how tall that
// view is, and every offset read or set stays within the room.

const KEPT = 200;
const LINE_PX = 16;
const ARROW_PX = 48;
const PAGE = 0.9;
const MARGIN = 16;

const keyOf = (selection) => `${selection.level}|${selection.fleet}|${selection.ship}|${selection.crew}`;

/** How far a key scrolls a stage `height` tall; null for keys that do not scroll. */
export function keyDelta(key, height) {
  if (key === "ArrowDown") return ARROW_PX;
  if (key === "ArrowUp") return -ARROW_PX;
  if (key === "PageDown") return height * PAGE;
  if (key === "PageUp") return -height * PAGE;
  if (key === "End") return Infinity;
  if (key === "Home") return -Infinity;
  return null;
}

/** A wheel event's vertical travel in pixels, whatever unit it came in. */
export const wheelDelta = (event, height) => event.deltaY * (event.deltaMode === 1 ? LINE_PX : event.deltaMode === 2 ? height : 1);

export function createBoardScroll() {
  const offsets = new Map();
  // The room of the tier on show, as the last board frame said.
  let room = 0;
  const clamp = (value, within) => Math.max(0, Math.min(within, value));
  const stored = (selection) => offsets.get(keyOf(selection)) ?? 0;
  const current = (selection) => clamp(stored(selection), room);
  const set = (selection, value) => {
    const next = clamp(value, room);
    if (next === current(selection)) return false;
    if (offsets.size >= KEPT) offsets.clear();
    offsets.set(keyOf(selection), next);
    return true;
  };
  /** Scroll so `rect`, in stage coordinates, is in a view `height` tall. */
  const reveal = (selection, [, y, , h], height) => {
    if (y < MARGIN) return set(selection, current(selection) + y - MARGIN);
    if (y + h > height - MARGIN) return set(selection, current(selection) + Math.min(y + h - height + MARGIN, y - MARGIN));
    return false;
  };
  return {
    /** How far `selection` is scrolled on a tier with `within` pixels of room. */
    offset: (selection, within) => clamp(stored(selection), within),
    /** Scroll the tier on show by `dy`; true when the offset moved. */
    by: (selection, dy) => set(selection, current(selection) + dy),
    /** Whether the tier on show is taller than the board's view. */
    overflows: () => room > 0,
    /**
     * After a board frame for `selection`: once it is interactive, note its
     * tier's room (`frame.room`) and bring the node `revealId` into its view
     * (`frame.view` tall). A transition frame changes nothing, so the tier
     * being left keeps its room until the next one lands. True when the
     * offset moved, so the stage needs another frame.
     */
    afterFrame(frame, selection, revealId) {
      if (!frame.interactive) return false;
      room = frame.room;
      const hit = revealId ? frame.hits.find((entry) => entry.id === revealId && entry.rect) : null;
      return hit ? reveal(selection, hit.rect, frame.view) : false;
    },
    /** Forget every offset, as when the universe changes. */
    reset() {
      offsets.clear();
      room = 0;
    },
  };
}
