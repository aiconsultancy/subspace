import { Outlet } from "@tanstack/react-router";
import { cn } from "cn";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";

import { ChannelList } from "./ChannelList.tsx";

export interface ChannelsFrameProps {
  readonly initiative: string | undefined;
  readonly empty: boolean;
  /** In a single column the list and the channel are separate screens. */
  readonly atList: boolean;
}

/**
 * The list beside the open channel; or,
 * for someone whose fleets are not set up, why there is no list.
 */
export function ChannelsFrame({
  empty,
  atList,
  initiative,
}: ChannelsFrameProps) {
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
