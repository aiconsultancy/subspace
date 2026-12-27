import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { isIrcChannel } from "@/pages/channels/channels.ts";

import { ChannelComposer } from "./ChannelComposer.tsx";
import { ConnectionNotice } from "./ConnectionNotice.tsx";
import { MessageList } from "./MessageList.tsx";

import type { Channel, FleetChannels } from "@/pages/channels/channels.ts";
import type { Conversation } from "./conversation.ts";

export interface MessagesTabProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  /** Null while the fleet's chat is not open. */
  readonly conversation: Conversation | null;
}

/** A channel's messages, with the box to write one. */
export function MessagesTab({
  fleet,
  channel,
  conversation,
}: MessagesTabProps) {
  if (!isIrcChannel(channel))
    return (
      <div className="px-4 pt-5 md:px-8 md:pt-7">
        <EmptyState level={3} heading="This ship has no channel yet">
          Its messages show here once it has one.
        </EmptyState>
      </div>
    );

  if (fleet.chat === null)
    return (
      <div className="px-4 pt-5 md:px-8 md:pt-7">
        <EmptyState level={3} heading="Messages open in the desktop app">
          This fleet has no web chat address, so the browser shows Status and
          Status history only.
        </EmptyState>
      </div>
    );

  if (conversation === null)
    return (
      <div className="px-4 pt-5 md:px-8 md:pt-7">
        <Skeleton count={5} label="Loading messages…" />
      </div>
    );

  return (
    <>
      <ConnectionNotice fleetName={fleet.name} chat={conversation.chat} />
      <MessageList conversation={conversation} />
      <ChannelComposer conversation={conversation} />
    </>
  );
}
