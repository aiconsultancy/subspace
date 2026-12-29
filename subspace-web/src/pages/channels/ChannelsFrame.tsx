import { Outlet } from "@tanstack/react-router";
import { cn } from "cn";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { PaneDivider } from "@/components/patterns/PaneDivider.tsx";
import { usePaneWidth } from "@/lib/hooks/use-pane-width.ts";
import { useFleetChats } from "@/integrations/chat/use-chats.ts";

import { retainListDividerFocus } from "./channel-focus.ts";
import { useSingleColumn } from "./use-single-column.ts";
import { ChannelList } from "./ChannelList.tsx";

import type { FleetChannels } from "./channels.ts";

export interface ChannelsFrameProps {
  readonly fleets: readonly FleetChannels[];
  /** When the person's roles in the fleets were read. */
  readonly readAt: number;
  /** In a single column the list and the channel are separate screens. */
  readonly atList: boolean;
}

/**
 * The list beside the open channel, and the fleets' chats that fill both; or,
 * for someone whose fleets are not set up, why there is no channel list.
 */
export function ChannelsFrame({ fleets, readAt, atList }: ChannelsFrameProps) {
  const single = useSingleColumn();

  const { ref, width, divider } = usePaneWidth({
    key: "subspace.channels.listWidth",
    side: "left",
    initial: 232,
    min: 196,
    max: 380,
    reserve: 320,
  });

  useFleetChats(
    fleets.flatMap(({ chat }) => chat ?? []),
    readAt,
  );

  if (fleets.length === 0)
    return (
      <div className="p-4 sm:p-6">
        <EmptyState framed heading="No channels yet">
          None of your fleets has been set up. A fleet’s channels show here once
          it is.
        </EmptyState>
      </div>
    );

  return (
    <div
      ref={ref}
      style={{ "--list-width": `${width}px` }}
      className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] split:grid-cols-[var(--list-width)_0_minmax(0,1fr)]"
    >
      <ChannelList className={cn(!atList && "not-split:hidden")} />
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
