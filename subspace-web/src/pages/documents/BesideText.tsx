import { cn } from "cn";

import { PaneDivider } from "@/components/patterns/PaneDivider.tsx";
import { usePaneWidth } from "@/lib/hooks/use-pane-width.ts";

import type { ReactNode } from "react";

interface BesideTextProps {
  /** The text, to read or to edit, and what stands above and below it. */
  readonly children: ReactNode;
  readonly side: ReactNode;
  readonly sidebar?: boolean;
  readonly sideHidden?: boolean;
}

const documentSide =
  "@min-[780px]/document:sticky @min-[780px]/document:top-18.5 @min-[780px]/document:h-[calc(100dvh-10rem)]";

const revisionSide =
  "min-[981px]:sticky min-[981px]:top-18.5 min-[981px]:-m-1.5 min-[981px]:h-[calc(100dvh-10rem)] min-[981px]:overflow-y-auto min-[981px]:p-1.5 min-[981px]:**:scroll-my-1.5";

function retainDividerFocus(element: HTMLDivElement | null) {
  if (!element) return;

  return () => {
    if (!element.contains(document.activeElement)) return;

    document
      .querySelector<HTMLButtonElement>(
        'button[aria-controls="document-sidebar"]',
      )
      ?.focus({ preventScroll: true });
  };
}

/** A document with an independently scrolling side column that stacks below on narrow screens. */
export function BesideText({
  children,
  side,
  sidebar = false,
  sideHidden = false,
}: BesideTextProps) {
  const { ref, width, divider, fits } = usePaneWidth({
    key: "subspace.documents.width",
    side: "right",
    initial: (available) => available * 0.35,
    min: 310,
    reserve: 470,
  });

  return (
    <div ref={sidebar ? ref : undefined} className="@container/document">
      <div
        className={cn(
          "grid items-start gap-y-6",
          sidebar &&
            !sideHidden &&
            "@min-[780px]/document:grid-cols-[minmax(0,1fr)_0px_var(--document-sidebar-width,35%)] @min-[780px]/document:gap-x-3",
          !sidebar &&
            "min-[981px]:grid-cols-[minmax(0,1fr)_300px] min-[981px]:gap-x-6",
        )}
        style={fits ? { "--document-sidebar-width": `${width}px` } : undefined}
      >
        <div className="flex min-w-0 flex-col gap-4">{children}</div>
        {sidebar && fits && !sideHidden ? (
          <PaneDivider
            ref={retainDividerFocus}
            divider={divider}
            label="Resize document sidebar"
            controls="document-sidebar"
            className={`${documentSide} self-start`}
          />
        ) : null}
        <div
          id={sidebar ? "document-sidebar" : undefined}
          hidden={sideHidden}
          className={cn(
            "flex min-w-0 flex-col gap-4",
            sidebar
              ? `${documentSide} @min-[780px]/document:col-start-3 @min-[780px]/document:-m-1.5 @min-[780px]/document:overflow-y-auto @min-[780px]/document:p-1.5 @min-[780px]/document:**:scroll-my-1.5`
              : revisionSide,
          )}
        >
          {side}
        </div>
      </div>
    </div>
  );
}
