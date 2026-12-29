import { useMatch, useParams } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useWatchAllProjects } from "@/integrations/live/activity.ts";

import { ChannelLoadState } from "./ChannelLoadState.tsx";
import { ChannelsFrame } from "./ChannelsFrame.tsx";
import { ObserverChannels } from "./crew/ObserverChannels.tsx";
import { useObservedFleets } from "./crew/use-observed-fleets.ts";
import { useChannels } from "./use-channels.ts";
import { useChannelChats } from "./use-comms.ts";

/**
 * The frame of every Channels page: the list beside the open channel. On a
 * narrow window they are separate screens, and `/channels` is the list.
 */
export function ChannelsPage() {
  const { closed, failure, fleets, listed, filter, readAt, retry } =
    useChannels();

  const { fleet: fleetId } = useParams({ strict: false });
  const { me } = useIdentity();
  const observed = useObservedFleets(me.userId);

  const scopedObservers = observed.fleets.filter((fleet) =>
    filter.includes(fleet),
  );

  const pending =
    fleets === undefined ||
    (fleetId === undefined && (filter.pending || filter.error !== null));

  const atList =
    useMatch({ from: "/_shell/channels/", shouldThrow: false }) !== undefined;

  useWatchAllProjects();
  useChannelChats(fleets ?? [], readAt);

  if (closed || (atList && listed?.length === 0 && scopedObservers.length > 0))
    return (
      <ObserverChannels
        atList={atList}
        pending={observed.pending || filter.pending}
        fleets={observed.fleets}
        scoped={scopedObservers}
        initiative={filter.scope.selected?.name}
        failure={filter.error}
        onRetry={() => {
          void filter.scope.retry();
        }}
      />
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
      {pending ? (
        <ChannelLoadState
          failure={failure}
          onRetry={() => {
            void retry();
          }}
        />
      ) : (
        <ChannelsFrame
          empty={
            scopedObservers.length === 0 &&
            (fleets.length === 0 ||
              (listed?.length === 0 && fleetId === undefined))
          }
          observers={scopedObservers}
          initiative={filter.scope.selected?.name}
          atList={atList}
        />
      )}
    </>
  );
}
