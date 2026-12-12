// Movies and Business tiers can be taller than the stage, so they scroll
// up and down (never sideways). Each tier keeps its own offset while the
// universe stays the same. The wheel, the arrow, page, Home and End keys on
// the stage, and focusing an inspector row whose card is out of view move
// it. Pure state: main.js tells it how tall the tier on show is.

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
  let room = 0;
  const get = (selection) => Math.min(offsets.get(keyOf(selection)) ?? 0, room);
  const set = (selection, value) => {
    const next = Math.max(0, Math.min(room, value));
    if (next === get(selection)) return false;
    if (offsets.size >= KEPT) offsets.clear();
    offsets.set(keyOf(selection), next);
    return true;
  };
  /** Scroll so `rect`, in stage coordinates, is in view on a stage `height` tall. */
  const reveal = (selection, [, y, , h], height) => {
    if (y < MARGIN) return set(selection, get(selection) + y - MARGIN);
    if (y + h > height - MARGIN) return set(selection, get(selection) + Math.min(y + h - height + MARGIN, y - MARGIN));
    return false;
  };
  return {
    /** The offset for `selection`, as last set. */
    get: (selection) => offsets.get(keyOf(selection)) ?? 0,
    /** Scroll by `dy`; true when the offset moved. */
    by: (selection, dy) => set(selection, get(selection) + dy),
    /**
     * After a board frame for `selection` on a stage `height` tall: note how
     * tall its tier is, and bring the node `revealId` into view. True when
     * the offset moved, so the stage needs another frame.
     */
    afterFrame(frame, selection, height, revealId) {
      room = Math.max(0, frame.extent - height);
      const hit = revealId && frame.interactive ? frame.hits.find((entry) => entry.id === revealId && entry.rect) : null;
      return hit ? reveal(selection, hit.rect, height) : false;
    },
    /** Forget every offset, as when the universe changes. */
    reset() {
      offsets.clear();
    },
  };
}
