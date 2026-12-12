import {
  externalStore,
  useExternalStore,
} from "@/components/content/external-store.ts";

/**
 * The issues page has one issue preview at a time. Resting the pointer on
 * a card or row opens it after a delay; keyboard focus opens it at once.
 * A preview opened by focus stays while the pointer passes over other
 * cards, until blur or Escape. Nothing opens while a card is dragged or
 * its Move menu is open.
 */

export type PreviewMode = "focus" | "hover";

export interface OpenPreview {
  /** The card or row that owns the preview. */
  readonly owner: string;
  readonly mode: PreviewMode;
}

/** How long the pointer rests on a card before its preview opens. */
export const PREVIEW_OPEN_DELAY_MS = 400;

/** How long a hover preview waits after the pointer leaves the card and the preview. */
export const PREVIEW_CLOSE_DELAY_MS = 200;

/** The preview's element id; the open card points `aria-describedby` at it. */
export const PREVIEW_ID = "issue-preview";

const store = externalStore<OpenPreview | null>(null);
let openTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let pendingOwner: string | null = null;

/** Drags and open Move menus holding previews back. */
let holds = 0;

function cancelClose() {
  clearTimeout(closeTimer);
  closeTimer = undefined;
}

/** Stops a preview still waiting out its delay. */
export function cancelPendingPreview() {
  clearTimeout(openTimer);
  openTimer = undefined;
  pendingOwner = null;
}

function open(owner: string, mode: PreviewMode) {
  const current = store.get();

  if (holds > 0) return;

  if (
    mode === "hover" &&
    current !== null &&
    current.owner !== owner &&
    current.mode === "focus"
  )
    return;

  cancelClose();

  if (current?.owner === owner && current.mode === mode) return;

  store.set({ owner, mode });
}

/** The pointer rests on a card: open its preview after the delay. */
export function hoverPreview(owner: string) {
  if (holds > 0) return;

  cancelClose();

  const current = store.get();

  if (current?.owner === owner || pendingOwner === owner) return;

  cancelPendingPreview();
  pendingOwner = owner;
  openTimer = setTimeout(() => {
    openTimer = undefined;
    pendingOwner = null;
    open(owner, "hover");
  }, PREVIEW_OPEN_DELAY_MS);
}

/** A card took keyboard focus: open its preview now. */
export function focusPreview(owner: string) {
  cancelPendingPreview();
  open(owner, "focus");
}

/** Closes the preview if `owner` holds it (any when null), and any pending one. */
export function closePreview(owner: string | null = null) {
  if (owner === null || pendingOwner === owner) cancelPendingPreview();

  const current = store.get();

  if (current === null || (owner !== null && current.owner !== owner)) return;

  cancelClose();
  store.set(null);
}

/** The pointer left the card or the preview: close a hover preview after the delay. */
export function leavePreview(owner: string) {
  if (pendingOwner === owner) cancelPendingPreview();

  const current = store.get();

  if (current?.owner !== owner || current.mode !== "hover") return;

  cancelClose();
  closeTimer = setTimeout(() => {
    closeTimer = undefined;
    closePreview(owner);
  }, PREVIEW_CLOSE_DELAY_MS);
}

/** The pointer is on the preview itself: keep it open. */
export function keepPreview() {
  cancelClose();
}

/**
 * While a card is dragged or a Move menu is open, no preview shows: an
 * open one closes, a pending one stops, and none opens until every hold
 * is released. Returns the release.
 */
export function holdPreviews() {
  holds += 1;
  closePreview();

  let released = false;

  return () => {
    if (released) return;

    released = true;
    holds -= 1;
  };
}

/** True while a preview is open or waiting to open. */
export function previewActive() {
  return store.get() !== null || pendingOwner !== null;
}

/** The open preview, for rendering. */
export function useOpenPreview() {
  return useExternalStore(store);
}
