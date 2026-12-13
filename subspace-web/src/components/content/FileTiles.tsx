import { useMemo } from "react";

import { EntryTiles } from "./EntryTiles.tsx";
import { fileEntry } from "./types.ts";

import type { FileTile } from "./types.ts";
import type { EntryTilesProps } from "./EntryTiles.tsx";

export interface FileTilesProps {
  readonly tiles: readonly FileTile[];
  /** The accessible name of the list, for example "Attachments". */
  readonly label: string;
  /** Smaller tiles, for files in comments. */
  readonly compact?: boolean;
  readonly tileFocus?: EntryTilesProps["tileFocus"];
  readonly viewerFallback?: EntryTilesProps["viewerFallback"];
}

/**
 * File tiles with thumbnails, type badges and sizes; activating one opens
 * the viewer on that file, with the others reachable by the viewer's
 * arrows and strip. Image thumbnails load when they come near the screen.
 * A tile's `action` shows under it.
 */
export function FileTiles({
  tiles,
  label,
  compact = false,
  viewerFallback,
  tileFocus,
}: FileTilesProps) {
  const entries = useMemo(
    () => tiles.map(({ file, action }) => ({ item: fileEntry(file), action })),
    [tiles],
  );

  return (
    <EntryTiles
      tiles={entries}
      label={label}
      compact={compact}
      viewerFallback={viewerFallback}
      tileFocus={tileFocus}
    />
  );
}
