import { hoverCardStore } from "./hover-card-store.ts";

/**
 * The app has one reference card at a time. A tile opens it on hover,
 * keyboard focus or (on touch) as a sheet; opening another tile's card
 * replaces it, except that a card opened by focus stays while the pointer
 * passes over other tiles.
 */

/** How long a hover card waits after the pointer leaves the tile and the card. */
export const HOVER_CLOSE_DELAY_MS = 250;

/** The card's element id; the open tile points `aria-describedby` at it. */
export const REF_CARD_ID = "ui-ref-card";

/** The reference tiles' card: opens at once on hover, or as a sheet on touch. */
export const refCards = hoverCardStore<"sheet">({
  openDelayMs: 0,
  closeDelayMs: HOVER_CLOSE_DELAY_MS,
});
