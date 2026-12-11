import { useMemo } from "react";

import { EntryTiles } from "./EntryTiles.tsx";
import { fileEntry } from "./types.ts";

import type { ReactNode } from "react";
import type { FileItem } from "./types.ts";

export interface FileTilesProps {
  readonly files: readonly FileItem[];
  /** The accessible name of the list, for example "Attachments". */
  readonly label: string;
  /** Smaller tiles, for files in comments. */
  readonly compact?: boolean;
  /** Controls under a file's tile, such as Remove, by the file's index. */
  readonly renderAction?: ((index: number) => ReactNode) | undefined;
}

/**
 * File tiles with thumbnails, type badges and sizes; activating one opens
 * the viewer on that file, with the others reachable by the viewer's
 * arrows and strip. Image thumbnails load when they come near the screen.
 */
export function FileTiles({
  files,
  label,
  compact = false,
  renderAction,
}: FileTilesProps) {
  const items = useMemo(() => files.map((file) => fileEntry(file)), [files]);

  return (
    <EntryTiles
      items={items}
      label={label}
      compact={compact}
      renderAction={renderAction}
    />
  );
}
