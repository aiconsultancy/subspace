import { cn } from "cn";
import { useEffect, useRef } from "react";

import { FileThumb } from "./FileThumb.tsx";
import { entryKey, entryTitle } from "./viewer-entry.ts";

import type { ViewerItem } from "./types.ts";

export interface ViewerStripProps {
  readonly items: readonly ViewerItem[];
  readonly index: number;
  readonly onSelect: (index: number) => void;
}

/** Every item of the list as a small thumbnail; the current one scrolls into view. */
export function ViewerStrip({ items, index, onSelect }: ViewerStripProps) {
  const list = useRef<HTMLOListElement>(null);

  useEffect(() => {
    const element = list.current?.children.item(index);

    if (
      element !== null &&
      element !== undefined &&
      "scrollIntoView" in element
    )
      element.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [index]);

  return (
    <nav
      aria-label="All files in this list"
      className="shrink-0 border-t border-line bg-popover px-3 py-2.5"
    >
      <ol
        ref={list}
        className="flex justify-center gap-2 overflow-x-auto p-1 max-sm:justify-start"
      >
        {items.map((item, position) => {
          const title = entryTitle(item);
          const selected = position === index;

          return (
            <li key={entryKey(item)} className="shrink-0">
              <button
                type="button"
                aria-current={selected ? "true" : undefined}
                title={title}
                onClick={() => {
                  onSelect(position);
                }}
                className={cn(
                  "block w-[72px] overflow-hidden rounded-md border transition-opacity hover:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
                  selected
                    ? "border-primary opacity-100 ring-2 ring-primary"
                    : "border-line opacity-70",
                )}
              >
                <FileThumb item={item} size="strip" />
                <span className="sr-only">
                  {`${title}, ${position + 1} of ${items.length}`}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
