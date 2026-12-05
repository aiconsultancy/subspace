import { Icon } from "@/components/patterns/Icon.tsx";

import { FileThumb } from "./FileThumb.tsx";

import type { ReactNode, RefObject } from "react";
import type { ViewerItem } from "./types.ts";

export interface ViewerHeaderProps {
  readonly item: ViewerItem;
  readonly titleId: string;
  readonly title: string;
  readonly summary: string;
  readonly index: number;
  readonly count: number;
  /** Zoom, Show source, Download or Open page. */
  readonly tools: ReactNode;
  readonly closeRef: RefObject<HTMLButtonElement | null>;
  readonly onClose: () => void;
}

/**
 * The viewer's header: a small thumbnail, the title with its summary and
 * place in the list, the tools and Close. On a phone the tools wrap to a
 * second row.
 */
export function ViewerHeader({
  item,
  titleId,
  title,
  summary,
  index,
  count,
  tools,
  closeRef,
  onClose,
}: ViewerHeaderProps) {
  return (
    <header className="grid shrink-0 grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-b border-line bg-popover py-2.5 pr-2.5 pl-4 sm:grid-cols-[44px_minmax(0,1fr)_auto_auto]">
      <FileThumb
        item={item}
        size="header"
        className="col-start-1 row-start-1 rounded-[5px] border border-line"
      />
      <div className="col-start-2 row-start-1 min-w-0">
        <h2
          id={titleId}
          title={title}
          className="truncate text-[15px] font-semibold text-strong"
        >
          {title}
        </h2>
        <p className="flex min-w-0 items-center text-xs text-muted-foreground">
          <span className="truncate">{summary}</span>
          {count > 1 ? (
            <>
              <span className="sr-only">, </span>
              <span className="ml-2 shrink-0 border-l border-line pl-2 tabular-nums">
                {index + 1} of {count}
              </span>
            </>
          ) : null}
        </p>
      </div>
      <div className="col-span-3 col-start-1 row-start-2 flex flex-wrap items-center gap-2 sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:justify-end">
        {tools}
      </div>
      <button
        ref={closeRef}
        type="button"
        aria-label="Close"
        title="Close (Esc)"
        onClick={onClose}
        className="col-start-3 row-start-1 inline-flex size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring sm:col-start-4"
      >
        <Icon name="close" size={18} />
      </button>
    </header>
  );
}
