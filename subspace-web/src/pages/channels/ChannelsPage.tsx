import { useMatch, useParams } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useWatchAllProjects } from "@/integrations/live/activity.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { NoAccessPage } from "@/pages/shell/NoAccessPage.tsx";

import { ChannelsFrame } from "./ChannelsFrame.tsx";
import { useChannels } from "./use-channels.ts";

/**
 * The frame of every Channels page: the list beside the open channel. On a
 * narrow window they are separate screens, and `/channels` is the list.
 */
export function ChannelsPage() {
  const { closed, failure, fleets, connected, filter, readAt, retry } =
    useChannels();

  const { fleet: fleetId } = useParams({ strict: false });

  const atList =
    useMatch({ from: "/_shell/channels/", shouldThrow: false }) !== undefined;

  useWatchAllProjects();

  if (closed)
    return (
      <NoAccessPage title="Channels">
        Only a fleet’s admirals and administrators see its channels. A fleet
        administrator gives this access.
      </NoAccessPage>
    );

  return (
    <>
      <PageHeader
        title="Channels"
        description={
          fleets?.find(({ id }) => id === fleetId)?.name ??
          filter.scope.selected?.name ??
          "All fleets"
        }
        width="fill"
      />
      {connected === undefined ? (
        <div className="p-4 sm:p-6">
          {failure === null ? (
            <Skeleton variant="rows" count={6} label="Loading channels" />
          ) : (
            <ProblemState
              error={toApiError(failure)}
              what="channel list"
              onRetry={() => {
                void retry();
              }}
            />
          )}
        </div>
      ) : (
        <ChannelsFrame
          fleets={connected}
          initiative={filter.scope.selected?.name}
          readAt={readAt}
          atList={atList}
        />
      )}
    </>
  );
}
