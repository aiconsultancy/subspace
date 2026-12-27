import { Outlet, useMatch, useParams } from "@tanstack/react-router";
import { cn } from "cn";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { channelKeys } from "@/integrations/channels/keys.ts";
import {
  useActivityRefresh,
  useWatchAllProjects,
} from "@/integrations/live/activity.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { ChannelList } from "./ChannelList.tsx";
import { useChannels } from "./use-channels.ts";

/**
 * The frame of every Channels page: the list beside the open channel. On a
 * narrow window they are separate screens, and `/channels` is the list.
 */
export function ChannelsPage() {
  const { directory, fleets } = useChannels();
  const { fleet: fleetId } = useParams({ strict: false });

  const atList =
    useMatch({ from: "/_shell/channels/", shouldThrow: false }) !== undefined;

  useActivityRefresh(channelKeys.allStatuses);
  useWatchAllProjects();

  return (
    <>
      <PageHeader
        title="Channels"
        description={
          fleets?.find(({ id }) => id === fleetId)?.name ?? "All fleets"
        }
        width="fill"
      />
      {fleets === undefined ? (
        <div className="p-4 sm:p-6">
          {directory.isError ? (
            <ProblemState
              error={toApiError(directory.error)}
              what="channels"
              onRetry={() => {
                void directory.refetch();
              }}
            />
          ) : (
            <Skeleton variant="rows" count={6} label="Loading channels" />
          )}
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] md:grid-cols-[232px_minmax(0,1fr)]">
          <ChannelList className={cn(!atList && "max-md:hidden")} />
          <div
            className={cn(
              "flex min-h-0 min-w-0 flex-col",
              atList && "max-md:hidden",
            )}
          >
            <Outlet />
          </div>
        </div>
      )}
    </>
  );
}
