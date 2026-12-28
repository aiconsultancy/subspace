import { getRouteApi } from "@tanstack/react-router";
import { cn } from "cn";

import { useChannelView, useChat } from "@/integrations/chat/use-chats.ts";

import { ChannelColumn } from "./ChannelColumn.tsx";
import { DetailsPanel } from "./messages/DetailsPanel.tsx";

import type { Channel, FleetChannels } from "./channels.ts";

export interface OpenChannelProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
}

const route = getRouteApi("/_shell/channels/$fleet/$channel");

/** A channel, with the thread or the people opened beside it. */
export function OpenChannel({ fleet, channel }: OpenChannelProps) {
  const { details, thread } = route.useSearch();
  const chat = useChat(fleet.id);
  const view = useChannelView(chat, channel.name);

  const conversation =
    chat === null || view === null ? null : { fleet, channel, chat, view };

  /** The thread that is open; undefined while the people are. */
  const opened = details === "thread" ? thread : undefined;
  const isPanelOpen = conversation !== null && details !== undefined;

  return (
    <div className="@container relative flex min-h-0 flex-1">
      <div
        className={cn(
          "flex min-w-0 flex-1 flex-col",
          // A panel that covers the channel hides it from the keyboard too.
          isPanelOpen && "@max-2xl:invisible",
        )}
      >
        <ChannelColumn
          fleet={fleet}
          channel={channel}
          conversation={conversation}
          detailsShown={isPanelOpen}
        />
      </div>
      {isPanelOpen ? (
        <DetailsPanel
          conversation={conversation}
          opened={opened}
          hasThread={thread !== undefined}
        />
      ) : null}
    </div>
  );
}
