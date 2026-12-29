import { getRouteApi } from "@tanstack/react-router";

import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";

import { readTabs, tabLabels } from "./channel-tabs.ts";
import { ChannelHeading } from "./ChannelHeading.tsx";
import { ChannelTabs } from "./ChannelTabs.tsx";
import { ChannelActions } from "./ChannelActions.tsx";
import { MessagesTab } from "./messages/MessagesTab.tsx";
import { StatusTab } from "./StatusTab.tsx";

import type { Conversation } from "./messages/conversation.ts";
import type { OpenChannelProps } from "./OpenChannel.tsx";

export interface ChannelColumnProps extends OpenChannelProps {
  /** Null while the fleet's chat is not open. */
  readonly conversation: Conversation | null;
  readonly detailsShown: boolean;
}

const route = getRouteApi("/_shell/channels/$fleet/$channel");

/** A channel's name, its tabs, and the one that is open. */
export function ChannelColumn({
  fleet,
  channel,
  conversation,
  detailsShown,
}: ChannelColumnProps) {
  const { tabs, tab } = readTabs(channel, route.useSearch().tab);

  return (
    <>
      <ChannelHeading name={channel.name} topic={conversation?.view.topic}>
        <ChannelActions
          fleetId={fleet.id}
          channel={channel}
          detailsShown={detailsShown}
          connected={conversation !== null}
        />
      </ChannelHeading>
      <ChannelTabs tabs={tabs} current={tab} />
      {tab === "messages" ? (
        <MessagesTab
          fleet={fleet}
          channel={channel}
          conversation={conversation}
        />
      ) : (
        <ScrollRegion
          key={tab}
          label={tabLabels[tab]}
          className="relative min-h-0 flex-1 overflow-y-auto"
        >
          <div className="max-w-[760px] px-4 pt-5 pb-6 md:px-8 md:pt-7 md:pb-8">
            <StatusTab fleet={fleet} channel={channel} tab={tab} />
          </div>
        </ScrollRegion>
      )}
    </>
  );
}
