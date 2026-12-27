import { Link, getRouteApi } from "@tanstack/react-router";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";

import { readTabs, tabLabels } from "./channel-tabs.ts";
import { ChannelHeading } from "./ChannelHeading.tsx";
import { ChannelTabs } from "./ChannelTabs.tsx";
import { StatusTab } from "./StatusTab.tsx";
import { useChannels } from "./use-channels.ts";

const route = getRouteApi("/_shell/channels/$fleet/$channel");

/** One channel: its status, where its messages are, and its status history. */
export function ChannelPage() {
  const params = route.useParams();
  const { tab: wanted } = route.useSearch();
  const { fleets, statuses } = useChannels();
  const fleet = fleets?.find(({ id }) => id === params.fleet);

  const channel =
    fleet &&
    [fleet.starbase, fleet.command, ...fleet.ships].find(
      ({ id }) => id === params.channel,
    );

  if (fleet === undefined || channel === undefined)
    return (
      <div className="p-4 sm:p-6">
        <EmptyState
          framed
          icon="compass"
          heading="Channel unavailable"
          actions={
            <Link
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

  const { tabs, tab } = readTabs(channel, wanted);

  return (
    <>
      <ChannelHeading name={channel.name} />
      <ChannelTabs tabs={tabs} current={tab} />
      <ScrollRegion
        key={`${channel.id}:${tab}`}
        label={tabLabels[tab]}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="max-w-[760px] px-4 pt-5 pb-6 md:px-8 md:pt-7 md:pb-8">
          {tab === "messages" ? (
            <EmptyState level={3} heading="Messages open in the desktop app">
              For now, the browser shows Status and Status history only.
            </EmptyState>
          ) : (
            <StatusTab
              fleet={fleet}
              channel={channel}
              tab={tab}
              statuses={statuses.get(fleet.id)}
            />
          )}
        </div>
      </ScrollRegion>
    </>
  );
}
