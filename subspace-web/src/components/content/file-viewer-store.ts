import { externalStore, useExternalStore } from "@/lib/external-store.ts";
import { entryKey } from "./viewer-entry.ts";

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

const store = externalStore<FileViewerState | null>(null);
let returnFocus: HTMLElement | null = null;

/** Where focus goes once the closed viewer has left the page. */
let pendingFocus: HTMLElement | null = null;

/** Opens the viewer on `items[index]`, replacing one that is open. */
export function openFileViewer(
  owner: string,
  items: readonly ViewerItem[],
  index: number,
  opener: HTMLElement | null,
) {
  if (items.length === 0) return;

  if (store.get() === null) returnFocus = opener;

  store.set({
    owner,
    items,
    index: Math.max(0, Math.min(index, items.length - 1)),
  });
}

/** Moves to another item of the open list. */
export function moveFileViewer(index: number) {
  const current = store.get();

  if (current === null || index < 0 || index >= current.items.length) return;

  store.set({ ...current, index });
}

/** Keeps a viewer on its item or a remaining neighbour as its gallery changes. */
export function updateFileViewer(
  owner: string,
  items: readonly ViewerItem[],
  fallback: HTMLElement | null,
) {
  const current = store.get();

  if (current?.owner !== owner) return;

  if (returnFocus?.isConnected !== true) returnFocus = fallback;

  if (items.length === 0) {
    closeFileViewer();

    return;
  }

  const indices = new Map(items.map((item, index) => [entryKey(item), index]));

  const neighbours = [
    ...current.items.slice(current.index),
    ...current.items.slice(0, current.index).toReversed(),
  ];

  const index = neighbours
    .map((item) => indices.get(entryKey(item)))
    .find((position) => position !== undefined);

  store.set({ owner, items, index: index ?? 0 });
}

/**
 * Closes the viewer. Focus goes back to what opened it, if it is still on
 * the page, once the viewer's modal dialog has closed (see
 * `restoreViewerFocus`): while it is open the rest of the page is inert.
 */
export function closeFileViewer() {
  const current = store.get();

  if (current === null) return;

  pendingFocus = returnFocus;
  returnFocus = null;
  store.set(null);
}

/** Called as the viewer's dialog closes: focuses the opener after a close. */
export function restoreViewerFocus() {
  const target = pendingFocus;

  pendingFocus = null;

  if (target?.isConnected === true) target.focus();
}

/** Closes the viewer if `owner` renders it, as when the owner leaves the page. */
export function releaseFileViewer(owner: string) {
  const current = store.get();

  if (current?.owner === owner) {
    returnFocus = null;
    store.set(null);
  }
}

export function useFileViewer() {
  return useExternalStore(store);
}
