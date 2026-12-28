import type { ReactNode } from "react";

interface BesideTextProps {
  /** The text, to read or to edit, and what stands above and below it. */
  readonly children: ReactNode;
  readonly side: ReactNode;
  readonly sideHidden?: boolean;
}

/**
 * A document's text with a column beside it, or under it on a phone. Beside
 * the text the column stays in place and scrolls by itself. Its padding, 1.5,
 * gives the focus rings of its edges their room, so what it holds stands at
 * 20 from the top, as the other pages' columns do. Under the trail alone its
 * end is on the screen before the page scrolls. Each notice above it takes
 * the end below the screen until the page has scrolled as far.
 */
export function BesideText({
  children,
  side,
  sideHidden = false,
}: BesideTextProps) {
  return (
    <div className="grid items-start gap-6 min-[981px]:grid-cols-[minmax(0,1fr)_300px]">
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
      <div
        hidden={sideHidden}
        className="flex min-w-0 flex-col gap-4 min-[981px]:sticky min-[981px]:top-18.5 min-[981px]:-m-1.5 min-[981px]:h-[calc(100dvh-10rem)] min-[981px]:overflow-y-auto min-[981px]:p-1.5 min-[981px]:**:scroll-my-1.5"
      >
        {side}
      </div>
    </div>
  );
}
