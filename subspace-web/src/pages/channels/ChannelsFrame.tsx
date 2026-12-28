import { Outlet } from "@tanstack/react-router";
import { cn } from "cn";

import { useFleetChats } from "@/integrations/chat/use-chats.ts";

import { ChannelList } from "./ChannelList.tsx";

import type { FleetChannels } from "./channels.ts";

export interface ChannelsFrameProps {
  readonly fleets: readonly FleetChannels[];
  /** When the person's roles in the fleets were read. */
  readonly readAt: number;
  /** In a single column the list and the channel are separate screens. */
  readonly atList: boolean;
}

/** The list beside the open channel, and the fleets' chats that fill both. */
export function ChannelsFrame({ fleets, readAt, atList }: ChannelsFrameProps) {
  useFleetChats(
    fleets.flatMap(({ chat }) => chat ?? []),
    readAt,
  );

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] split:grid-cols-[232px_minmax(0,1fr)]">
      <ChannelList className={cn(!atList && "not-split:hidden")} />
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col",
          atList && "not-split:hidden",
        )}
      >
        <Outlet />
      </div>
    </div>
  );
}
