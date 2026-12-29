import { Outlet } from "@tanstack/react-router";
import { cn } from "cn";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { PaneDivider } from "@/components/patterns/PaneDivider.tsx";
import { usePaneWidth } from "@/lib/hooks/use-pane-width.ts";

import { retainListDividerFocus } from "./channel-focus.ts";
import { useSingleColumn } from "./use-single-column.ts";
import { ChannelList } from "./ChannelList.tsx";

import type { Fleet } from "@/integrations/fleets/types.ts";

export interface ChannelsFrameProps {
  readonly initiative: string | undefined;
  readonly empty: boolean;
  readonly observers: readonly Fleet[];
  /** In a single column the list and the channel are separate screens. */
  readonly atList: boolean;
}

/**
 * The scoped channel list, its divider and the open conversation.
 */
export function ChannelsFrame({
  empty,
  observers,
  atList,
  initiative,
}: ChannelsFrameProps) {
  const single = useSingleColumn();

  const { ref, width, divider } = usePaneWidth({
    key: "subspace.channels.listWidth",
    side: "left",
    initial: 232,
    min: 196,
    max: 380,
    reserve: 320,
  });

  if (empty)
    return (
      <div className="p-4 sm:p-6">
        <EmptyState framed heading="No channels yet">
          {initiative
            ? `No fleets you operate are linked to ${initiative} or its sub-initiatives. Choose another initiative or All initiatives.`
            : "None of your fleets has been set up. A fleet’s channels show here once it is."}
        </EmptyState>
      </div>
    );

  return (
    <div
      ref={ref}
      style={{ "--list-width": `${width}px` }}
      className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] split:grid-cols-[var(--list-width)_0_minmax(0,1fr)]"
    >
      <ChannelList
        className={cn(!atList && "not-split:hidden")}
        observers={observers}
      />
      {single ? null : (
        <PaneDivider
          ref={retainListDividerFocus}
          divider={divider}
          label="Resize channel list"
        />
      )}
      <div
        className={cn(
          "isolate flex min-h-0 min-w-0 flex-col split:col-start-3",
          atList && "not-split:hidden",
        )}
      >
        <Outlet />
      </div>
    </div>
  );
}
