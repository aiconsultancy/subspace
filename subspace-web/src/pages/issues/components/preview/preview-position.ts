/**
 * Where an issue preview goes: 8px to the right of its card when it fits,
 * else to its left, else below it (or above when below does not fit),
 * always kept 16px from the sides and 8px from the top and bottom of the
 * viewport.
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
}

type Anchor = Pick<DOMRect, "bottom" | "left" | "right" | "top">;

const GAP = 8;
const SIDE_MARGIN = 16;
const END_MARGIN = 8;

function clamp(value: number, low: number, high: number) {
  return Math.max(low, Math.min(value, high));
}

export function placePreview(
  anchor: Anchor,
  card: CardBox,
  viewport: Viewport,
): PreviewPlace {
  const maxTop = viewport.height - END_MARGIN - card.height;
  const sideTop = clamp(anchor.top, END_MARGIN, maxTop);
  const right = anchor.right + GAP;

  if (right + card.width <= viewport.width - SIDE_MARGIN)
    return { top: sideTop, left: right, side: "right" };

  const left = anchor.left - GAP - card.width;

  if (left >= SIDE_MARGIN) return { top: sideTop, left, side: "left" };

  const across = clamp(
    anchor.left,
    SIDE_MARGIN,
    viewport.width - SIDE_MARGIN - card.width,
  );

  const below = anchor.bottom + GAP;
  const above = anchor.top - GAP - card.height;

  if (below + card.height <= viewport.height - END_MARGIN || above < END_MARGIN)
    return {
      top: clamp(below, END_MARGIN, maxTop),
      left: across,
      side: "below",
    };

  return { top: above, left: across, side: "above" };
}
