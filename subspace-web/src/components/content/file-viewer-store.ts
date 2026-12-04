import { useSyncExternalStore } from "react";

import type { ViewerItem } from "./types.ts";

/**
 * The app shows one file viewer at a time. The component that opened it
 * (a tile grid, a Markdown body) renders it while it owns the viewer;
 * opening another replaces it, and closing returns focus to whatever
 * opened the first one.
 */

export interface FileViewerState {
  /** The component that renders the viewer. */
  readonly owner: string;
  readonly items: readonly ViewerItem[];
  readonly index: number;
}

let current: FileViewerState | null = null;
let returnFocus: HTMLElement | null = null;

/** Where focus goes once the closed viewer has left the page. */
let pendingFocus: HTMLElement | null = null;
const listeners = new Set<() => void>();

function publish(next: FileViewerState | null) {
  current = next;

  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

function snapshot() {
  return current;
}

/** Opens the viewer on `items[index]`, replacing one that is open. */
export function openFileViewer(
  owner: string,
  items: readonly ViewerItem[],
  index: number,
  opener: HTMLElement | null,
) {
  if (items.length === 0) return;

  if (current === null) returnFocus = opener;

  publish({
    owner,
    items,
    index: Math.max(0, Math.min(index, items.length - 1)),
  });
}

/** Moves to another item of the open list. */
export function moveFileViewer(index: number) {
  if (current === null || index < 0 || index >= current.items.length) return;

  publish({ ...current, index });
}

/**
 * Closes the viewer. Focus goes back to what opened it, if it is still on
 * the page, once the viewer's modal dialog has closed (see
 * `restoreViewerFocus`): while it is open the rest of the page is inert.
 */
export function closeFileViewer() {
  if (current === null) return;

  pendingFocus = returnFocus;
  returnFocus = null;
  publish(null);
}

/** Called as the viewer's dialog closes: focuses the opener after a close. */
export function restoreViewerFocus() {
  const target = pendingFocus;

  pendingFocus = null;

  if (target?.isConnected === true) target.focus();
}

/** Closes the viewer if `owner` renders it, as when the owner leaves the page. */
export function releaseFileViewer(owner: string) {
  if (current?.owner === owner) {
    returnFocus = null;
    publish(null);
  }
}

export function useFileViewer() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
