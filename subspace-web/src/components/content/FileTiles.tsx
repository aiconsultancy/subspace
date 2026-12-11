import { useMemo } from "react";

import { EntryTiles } from "./EntryTiles.tsx";
import { fileEntry } from "./types.ts";

import type { FileItem } from "./types.ts";

export interface FileTilesProps {
  readonly files: readonly FileItem[];
  /** The accessible name of the list, for example "Attachments". */
  readonly label: string;
  /** Smaller tiles, for files in comments. */
  readonly compact?: boolean;
}

/**
 * File tiles with thumbnails, type badges and sizes; activating one opens
 * the viewer on that file, with the others reachable by the viewer's
 * arrows and strip. Image thumbnails load when they come near the screen.
 * A file's `action` shows under its tile.
 */
export function FileTiles({ files, label, compact = false }: FileTilesProps) {
  const tiles = useMemo(
    () => files.map((file) => ({ item: fileEntry(file), action: file.action })),
    [files],
  );

  return <EntryTiles tiles={tiles} label={label} compact={compact} />;
}
