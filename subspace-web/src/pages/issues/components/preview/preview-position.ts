/**
 * Where an issue preview goes: 8px to the right of its card when it fits,
 * else to its left, else below it (or above when only above fits), always
 * kept 16px from the sides and 8px from the top and bottom of the
 * viewport. When it fits whole neither beside nor above or below, it takes
 * the larger of the rooms above and below with its height limited, so it
 * never covers the card (and the card's link stays clickable).
 */
import type {
  CardBox,
  Viewport,
} from "@/components/content/ref-card-position.ts";

export type PreviewSide = "right" | "left" | "below" | "above";

export interface PreviewPlace {
  readonly top: number;
  readonly left: number;
  readonly side: PreviewSide;
  /** Its height limit in pixels, where it must scroll; null for its own height. */
  readonly maxHeight: number | null;
}

type Anchor = Pick<DOMRect, "bottom" | "left" | "right" | "top">;

const GAP = 8;
const SIDE_MARGIN = 16;
const END_MARGIN = 8;

function clamp(value: number, low: number, high: number) {
  return Math.max(low, Math.min(value, high));
}

/** The tallest a preview grows: 80% of the window, and at most 36rem. */
export function previewHeightCap(viewport: Viewport) {
  return Math.min(viewport.height * 0.8, 576);
}

/** `card` is the preview's own size, before any height limit. */
export function placePreview(
  anchor: Anchor,
  card: CardBox,
  viewport: Viewport,
): PreviewPlace {
  const sideTop = clamp(
    anchor.top,
    END_MARGIN,
    viewport.height - END_MARGIN - card.height,
  );

  const right = anchor.right + GAP;

  if (right + card.width <= viewport.width - SIDE_MARGIN)
    return { top: sideTop, left: right, side: "right", maxHeight: null };

  const left = anchor.left - GAP - card.width;

  if (left >= SIDE_MARGIN)
    return { top: sideTop, left, side: "left", maxHeight: null };

  const across = clamp(
    anchor.left,
    SIDE_MARGIN,
    viewport.width - SIDE_MARGIN - card.width,
  );

  const below = anchor.bottom + GAP;
  const roomBelow = viewport.height - END_MARGIN - below;
  const roomAbove = anchor.top - GAP - END_MARGIN;

  if (card.height <= roomBelow)
    return { top: below, left: across, side: "below", maxHeight: null };

  if (card.height <= roomAbove)
    return {
      top: anchor.top - GAP - card.height,
      left: across,
      side: "above",
      maxHeight: null,
    };

  if (roomBelow >= roomAbove)
    return {
      top: below,
      left: across,
      side: "below",
      maxHeight: Math.max(roomBelow, 0),
    };

  return {
    top: END_MARGIN,
    left: across,
    side: "above",
    maxHeight: Math.max(roomAbove, 0),
  };
}
