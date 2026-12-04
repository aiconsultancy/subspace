import { cn } from "cn";
import { useId } from "react";

import { EntryTile } from "./EntryTile.tsx";
import { openFileViewer } from "./file-viewer-store.ts";
import { FileViewerHost } from "./FileViewerHost.tsx";
import { entryKey } from "./viewer-entry.ts";

import type { ViewerItem } from "./types.ts";

export interface EntryTilesProps {
  readonly items: readonly ViewerItem[];
  readonly label: string;
  readonly compact: boolean;
}

/** A grid of tiles; each opens the viewer on itself with the whole grid as its list. */
export function EntryTiles({ items, label, compact }: EntryTilesProps) {
  const owner = useId();

  return (
    <>
      <ul
        aria-label={label}
        className={cn(
          "grid",
          compact
            ? "mt-2 grid-cols-[repeat(auto-fill,minmax(124px,156px))] gap-2"
            : "grid-cols-[repeat(auto-fill,minmax(156px,1fr))] gap-3",
        )}
      >
        {items.map((item, index) => (
          <li key={entryKey(item)} className="min-w-0">
            <EntryTile
              item={item}
              compact={compact}
              onOpen={(opener) => {
                openFileViewer(owner, items, index, opener);
              }}
            />
          </li>
        ))}
      </ul>
      <FileViewerHost owner={owner} />
    </>
  );
}
