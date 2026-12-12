import { cn } from "cn";
import { useId, useLayoutEffect, useMemo } from "react";

import { EntryTile } from "./EntryTile.tsx";
import { openFileViewer, updateFileViewer } from "./file-viewer-store.ts";
import { FileViewerHost } from "./FileViewerHost.tsx";
import { entryKey } from "./viewer-entry.ts";

import type { ReactNode, RefObject } from "react";
import type { ViewerItem } from "./types.ts";

/** One tile: what it opens, and anything shown under it. */
export interface EntryTile {
  readonly item: ViewerItem;
  readonly action?: ReactNode | undefined;
}

export interface EntryTilesProps {
  readonly tiles: readonly EntryTile[];
  readonly label: string;
  readonly compact: boolean;
  /** Follow changes to the open gallery and use this if its opener disappears. */
  readonly viewerFallback?: RefObject<HTMLElement | null> | undefined;
}

/** A grid of tiles; each opens the viewer on itself with the whole grid as its list. */
export function EntryTiles({
  tiles,
  label,
  compact,
  viewerFallback,
}: EntryTilesProps) {
  const owner = useId();
  const items = useMemo(() => tiles.map((tile) => tile.item), [tiles]);

  useLayoutEffect(() => {
    if (viewerFallback !== undefined)
      updateFileViewer(owner, items, viewerFallback.current);
  }, [owner, items, viewerFallback]);

  return (
    <>
      {viewerFallback !== undefined && tiles.length === 0 ? null : (
        <ul
          aria-label={label}
          className={cn(
            "grid",
            compact
              ? "mt-2 grid-cols-[repeat(auto-fill,minmax(124px,156px))] gap-2"
              : "grid-cols-[repeat(auto-fill,minmax(156px,1fr))] gap-3",
          )}
        >
          {tiles.map(({ item, action }, index) => (
            <li key={entryKey(item)} className="flex min-w-0 flex-col gap-1">
              <EntryTile
                item={item}
                compact={compact}
                onOpen={(opener) => {
                  openFileViewer(owner, items, index, opener);
                }}
              />
              {action}
            </li>
          ))}
        </ul>
      )}
      <FileViewerHost owner={owner} />
    </>
  );
}
