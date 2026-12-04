import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";

import { RefCardHostContext } from "./ref-card-host.ts";
import { ViewerStrip } from "./ViewerStrip.tsx";

import type { ReactNode } from "react";
import type { ViewerItem } from "./types.ts";

export interface ViewerBodyProps {
  readonly items: readonly ViewerItem[];
  readonly index: number;
  readonly onMove: (index: number) => void;
  /** The stage shows a checkerboard behind images. */
  readonly checkerboard?: boolean;
  /** Where reference cards for tiles on the stage go: the viewer's dialog. */
  readonly cardHost?: Element | null;
  readonly children: ReactNode;
}

const NAV_BUTTON =
  "absolute top-1/2 z-10 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-popover text-foreground shadow-sm hover:bg-accent disabled:opacity-40 disabled:hover:bg-popover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring max-sm:hidden";

/**
 * The stage, with Previous and Next beside it and the strip of items below
 * it when there is more than one item. Previous and Next follow the stage's
 * content in the tab order, so Tab reaches the content first.
 */
export function ViewerBody({
  items,
  index,
  onMove,
  checkerboard = false,
  cardHost = null,
  children,
}: ViewerBodyProps) {
  const count = items.length;
  const several = count > 1;

  return (
    <>
      <div
        className={cn(
          "relative min-h-0 flex-1 bg-foreground/3 sm:data-[several]:px-[60px]",
          checkerboard && "viewer-checkerboard",
        )}
        data-several={several ? "" : undefined}
      >
        <RefCardHostContext value={cardHost}>{children}</RefCardHostContext>
        {several ? (
          <>
            <button
              type="button"
              aria-label="Previous"
              title="Previous (←)"
              disabled={index === 0}
              onClick={() => {
                onMove(index - 1);
              }}
              className={`${NAV_BUTTON} left-2.5`}
            >
              <Icon name="chevronLeft" size={18} />
            </button>
            <button
              type="button"
              aria-label="Next"
              title="Next (→)"
              disabled={index === count - 1}
              onClick={() => {
                onMove(index + 1);
              }}
              className={`${NAV_BUTTON} right-2.5`}
            >
              <Icon name="chevronRight" size={18} />
            </button>
          </>
        ) : null}
      </div>
      {several ? (
        <ViewerStrip items={items} index={index} onSelect={onMove} />
      ) : null}
    </>
  );
}
