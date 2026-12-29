import { cn } from "cn";

import { FileThumb } from "./FileThumb.tsx";
import { entrySummary, entryTitle } from "./viewer-entry.ts";

import type { ViewerItem } from "./types.ts";

export interface EntryTileProps {
  readonly item: ViewerItem;
  readonly compact: boolean;
  readonly onOpen: (opener: HTMLElement) => void;
}

/** One tile: a button with the thumbnail, the name and the summary, that opens the viewer. */
export function EntryTile({ item, compact, onOpen }: EntryTileProps) {
  const title = entryTitle(item);
  const summary = entrySummary(item);

  return (
    <button
      type="button"
      aria-haspopup="dialog"
      title={title}
      onClick={(event) => {
        onOpen(event.currentTarget);
      }}
      className="group flex w-full cursor-zoom-in flex-col overflow-hidden rounded-lg border border-line bg-popover text-left hover:border-strong/40 hover:shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <FileThumb item={item} size="tile" className="border-b border-line" />
      <span
        className={cn(
          "flex w-full min-w-0 flex-col",
          compact ? "gap-0 px-2 py-1.5" : "gap-0.5 px-3 py-2",
        )}
      >
        <span
          className={cn(
            "truncate font-semibold text-strong",
            compact ? "text-xs" : "text-[13px]",
          )}
        >
          {title}
          <span className="opacity-0 select-none">,</span>
        </span>
        <span
          className={cn(
            "truncate text-muted-foreground",
            compact ? "text-[11px] pointer-coarse:text-xs" : "text-xs",
          )}
        >
          {summary}
        </span>
      </span>
    </button>
  );
}
