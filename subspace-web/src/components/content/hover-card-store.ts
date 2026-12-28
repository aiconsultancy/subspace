import { useSyncExternalStore } from "react";

import { externalStore } from "@/lib/external-store.ts";

/**
 * One hover card at a time for a family of triggers (reference tiles,
 * issue cards and rows). The pointer resting on a trigger opens its card,
 * after a delay where the family has one; keyboard focus opens it at once;
 * a touch family may open it as a sheet. A card opened by focus stays
 * while the pointer passes over other triggers. Leaving the trigger and
 * the card closes a hover card after a short delay, which only coming back
 * to that trigger or that card cancels.
 */

/** How a card opens; a family whose card can open as a sheet adds "sheet". */
export type HoverCardMode<Sheet extends "sheet" = never> =
  | "focus"
  | "hover"
  | Sheet;

export interface OpenHoverCard<Sheet extends "sheet" = never> {
  /** The trigger that owns the card. */
  readonly owner: string;
  readonly mode: HoverCardMode<Sheet>;
}

export interface HoverCardOptions {
  /** How long the pointer rests on a trigger before its card opens. */
  readonly openDelayMs: number;
  /** How long a hover card waits after the pointer leaves the trigger and the card. */
  readonly closeDelayMs: number;
  /** Nothing opens until a page turns the family on with `enable`. */
  readonly gated?: boolean;
}

export type HoverCardStore<Sheet extends "sheet" = never> = ReturnType<
  typeof hoverCardStore<Sheet>
>;

/** A family of triggers sharing one card. */
export function hoverCardStore<Sheet extends "sheet" = never>({
  openDelayMs,
  closeDelayMs,
  gated = false,
}: HoverCardOptions) {
  const store = externalStore<OpenHoverCard<Sheet> | null>(null);
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingOwner: string | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let closingOwner: string | null = null;
  /** Drags and open menus holding cards back. */
  let holds = 0;
  /** Pages that turned a gated family on. */
  let enabled = 0;

  const blocked = () => holds > 0 || (gated && enabled === 0);

  /** Stops a pending close: any, or only `owner`'s. */
  function cancelClose(owner: string | null = null) {
    if (owner !== null && closingOwner !== owner) return;

    clearTimeout(closeTimer);
    closeTimer = undefined;
    closingOwner = null;
  }

  /** Stops a card still waiting out its open delay. */
  function cancelPending() {
    clearTimeout(openTimer);
    openTimer = undefined;
    pendingOwner = null;
  }

  /** Closes the card if `owner` holds it (any when null), and any pending one. */
  function close(owner: string | null = null) {
    if (owner === null || pendingOwner === owner) cancelPending();

    const current = store.get();

    if (current === null || (owner !== null && current.owner !== owner)) return;

    cancelClose();
    store.set(null);
  }

  /** Opens a trigger's card now. A focus card is not replaced by another trigger's hover. */
  function open(owner: string, mode: HoverCardMode<Sheet>) {
    const current = store.get();

    if (blocked()) return;

    if (
      mode === "hover" &&
      current !== null &&
      current.owner !== owner &&
      current.mode !== "hover"
    )
      return;

    cancelClose();

    if (current?.owner === owner && current.mode === mode) return;

    store.set({ owner, mode });
  }

  return {
    get: store.get,
    subscribe: store.subscribe,
    open,
    close,

    /** The pointer rests on a trigger: open its card after the delay. */
    hover(owner: string) {
      if (blocked()) return;

      if (store.get()?.owner === owner) {
        // Back on its own trigger: the card stays, and nothing else opens.
        cancelClose(owner);
        cancelPending();

        return;
      }

      if (pendingOwner === owner) return;

      cancelPending();

      if (openDelayMs === 0) {
        open(owner, "hover");

        return;
      }

      pendingOwner = owner;
      openTimer = setTimeout(() => {
        openTimer = undefined;
        pendingOwner = null;
        open(owner, "hover");
      }, openDelayMs);
    },

    /** A trigger took keyboard focus: open its card now. */
    focus(owner: string) {
      cancelPending();
      open(owner, "focus");
    },

    /** The pointer left the trigger or the card: close a hover card after the delay. */
    leave(owner: string) {
      if (pendingOwner === owner) cancelPending();

      const current = store.get();

      if (current?.owner !== owner || current.mode !== "hover") return;

      cancelClose();
      closingOwner = owner;
      closeTimer = setTimeout(() => {
        closeTimer = undefined;
        closingOwner = null;
        close(owner);
      }, closeDelayMs);
    },

    /** The pointer is on `owner`'s card: keep it open. */
    keep(owner: string) {
      cancelClose(owner);
    },

    /** Stops a card still waiting to open. */
    cancelPending,

    /**
     * While a card is dragged or a menu is open, no card shows: an open one
     * closes, a pending one stops, and none opens until every hold is
     * released. Returns the release.
     */
    hold() {
      holds += 1;
      close();

      let released = false;

      return () => {
        if (released) return;

        released = true;
        holds -= 1;
      };
    },

    /** Turns a gated family on while a page shows it. Returns the switch off. */
    enable() {
      enabled += 1;

      let done = false;

      return () => {
        if (done) return;

        done = true;
        enabled -= 1;
        close();
      };
    },

    /** True while a card is open or waiting to open. */
    active() {
      return store.get() !== null || pendingOwner !== null;
    },
  };
}

function modeOf<Sheet extends "sheet">(
  card: OpenHoverCard<Sheet> | null,
  owner: string,
) {
  return card?.owner === owner ? card.mode : null;
}

/** How `owner`'s card is open, or null; re-renders only when that changes. */
export function useHoverCardMode<Sheet extends "sheet">(
  cards: HoverCardStore<Sheet>,
  owner: string,
) {
  const read = () => modeOf(cards.get(), owner);

  return useSyncExternalStore(cards.subscribe, read, read);
}
