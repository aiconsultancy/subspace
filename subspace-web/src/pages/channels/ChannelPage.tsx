import { Link, getRouteApi } from "@tanstack/react-router";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";

import { OutsideInitiative } from "@/pages/projects/OutsideInitiative.tsx";
import { channelsOf } from "./channels.ts";
import { channelBackId } from "./channel-focus.ts";
import { OpenChannel } from "./OpenChannel.tsx";
import { useChannels } from "./use-channels.ts";

const route = getRouteApi("/_shell/channels/$fleet/$channel");

/** The channel the address names. */
export function ChannelPage() {
  const params = route.useParams();
  const { fleets, filter } = useChannels();
  const fleet = fleets?.find(({ id }) => id === params.fleet);

  const channel =
    fleet && channelsOf(fleet).find(({ id }) => id === params.channel);

  if (fleet === undefined || channel === undefined)
    return (
      <div className="p-4 sm:p-6">
        <EmptyState
          framed
          icon="compass"
          heading="Channel unavailable"
          actions={
            <Link
              id={channelBackId}
              to="/channels"
              className={buttonVariants({ variant: "outline" })}
            >
              Back to channels
            </Link>
          }
        >
          Check the address, or choose a channel from the list.
        </EmptyState>
      </div>
    );

  const matches = filter.scope.readableInitiatives?.filter((item) =>
    item.effectiveFleetIds?.includes(fleet.id),
  );

  return (
    <>
      {filter.includes(fleet) ? null : (
        <OutsideInitiative
          initiativeId={matches?.length === 1 ? matches[0]?.id : null}
        />
      )}
      <OpenChannel
        // Every fleet has a channel with the ID `starbase`.
        key={`${fleet.id}:${channel.id}`}
        fleet={fleet}
        channel={channel}
      />
    </>
  );
}
