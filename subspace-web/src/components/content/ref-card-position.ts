/**
 * Where a floating reference card goes: 8px under its tile when it fits,
 * else above, kept 16px from the sides and 8px from the top and bottom of
 * the viewport.
 */

export interface CardBox {
  readonly width: number;
  readonly height: number;
}

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export interface CardPlace {
  readonly top: number;
  readonly left: number;
}

const GAP = 8;
const SIDE_MARGIN = 16;
const END_MARGIN = 8;

export function placeRefCard(
  anchor: Pick<DOMRect, "bottom" | "left" | "top">,
  card: CardBox,
  viewport: Viewport,
): CardPlace {
  const maxLeft = viewport.width - SIDE_MARGIN - card.width;
  const left = Math.max(SIDE_MARGIN, Math.min(anchor.left, maxLeft));
  const below = anchor.bottom + GAP;
  const above = anchor.top - GAP - card.height;
  const fitsBelow = below + card.height <= viewport.height - END_MARGIN;
  const top = fitsBelow || above < END_MARGIN ? below : above;
  const maxTop = viewport.height - END_MARGIN - card.height;

  return { top: Math.max(END_MARGIN, Math.min(top, maxTop)), left };
}

/** True when any of the tile is still inside the viewport. */
export function isInViewport(
  anchor: Pick<DOMRect, "bottom" | "left" | "right" | "top">,
  viewport: Viewport,
) {
  return (
    anchor.bottom > 0 &&
    anchor.top < viewport.height &&
    anchor.right > 0 &&
    anchor.left < viewport.width
  );
}
