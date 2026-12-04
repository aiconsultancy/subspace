import { externalStore, useExternalStore } from "./external-store.ts";

/**
 * The app has one reference card at a time. A tile opens it on hover,
 * keyboard focus or (on touch) as a sheet; opening another tile's card
 * replaces it, except that a card opened by focus stays while the pointer
 * passes over other tiles.
 */

export type RefCardMode = "focus" | "hover" | "sheet";

export interface OpenRefCard {
  /** The tile that owns the card. */
  readonly tile: string;
  readonly mode: RefCardMode;
}

/** How long a hover card waits after the pointer leaves the tile and the card. */
export const HOVER_CLOSE_DELAY_MS = 250;

/** The card's element id; the open tile points `aria-describedby` at it. */
export const REF_CARD_ID = "ui-ref-card";

const store = externalStore<OpenRefCard | null>(null);
let closeTimer: ReturnType<typeof setTimeout> | undefined;

/** Stops a pending hover close. */
export function cancelRefCardClose() {
  clearTimeout(closeTimer);
  closeTimer = undefined;
}

/** Opens a tile's card. A focus card is not replaced by another tile's hover. */
export function openRefCard(tile: string, mode: RefCardMode) {
  const current = store.get();

  cancelRefCardClose();

  if (
    mode === "hover" &&
    current !== null &&
    current.tile !== tile &&
    current.mode !== "hover"
  )
    return;

  if (current?.tile === tile && current.mode === mode) return;

  store.set({ tile, mode });
}

/** Closes the card if `tile` owns it (any tile when `tile` is null). */
export function closeRefCard(tile: string | null = null) {
  const current = store.get();

  if (current === null || (tile !== null && current.tile !== tile)) return;

  cancelRefCardClose();
  store.set(null);
}

/** Closes a hover card after the delay, unless something cancels it first. */
export function scheduleRefCardClose(tile: string) {
  const current = store.get();

  if (current?.tile !== tile || current.mode !== "hover") return;

  cancelRefCardClose();
  closeTimer = setTimeout(() => {
    closeTimer = undefined;
    closeRefCard(tile);
  }, HOVER_CLOSE_DELAY_MS);
}

/** The open card, for rendering. */
export function useRefCard() {
  return useExternalStore(store);
}
