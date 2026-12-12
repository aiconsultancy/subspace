import { hoverCardStore } from "@/components/content/hover-card-store.ts";

/**
 * The issues page has one issue preview at a time. Resting the pointer on
 * a card or row opens it after a delay; keyboard focus opens it at once.
 * A preview opened by focus stays while the pointer passes over other
 * cards, until blur or Escape. Nothing opens while a card is dragged or
 * its Move menu is open, nor on a page that does not mount the preview's
 * guards.
 */

/** How long the pointer rests on a card before its preview opens. */
export const PREVIEW_OPEN_DELAY_MS = 400;

/** How long a hover preview waits after the pointer leaves the card and the preview. */
export const PREVIEW_CLOSE_DELAY_MS = 200;

/** The preview's element id; the open card points `aria-describedby` at it. */
export const PREVIEW_ID = "issue-preview";

/** The issue cards' and rows' preview. */
export const issuePreviews = hoverCardStore({
  openDelayMs: PREVIEW_OPEN_DELAY_MS,
  closeDelayMs: PREVIEW_CLOSE_DELAY_MS,
  gated: true,
});
