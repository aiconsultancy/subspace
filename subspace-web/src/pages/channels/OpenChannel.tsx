import { getRouteApi } from "@tanstack/react-router";
import { cn } from "cn";

import { useChannelView, useChat } from "@/integrations/chat/use-chats.ts";

import { ChannelColumn } from "./ChannelColumn.tsx";
import { DetailsPanel } from "./messages/DetailsPanel.tsx";

import type { FleetStatuses } from "@/integrations/channels/queries.ts";
import type { Channel, FleetChannels } from "./channels.ts";

export interface OpenChannelProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly statuses: FleetStatuses | undefined;
}

const route = getRouteApi("/_shell/channels/$fleet/$channel");

/** A channel, with the thread or the people opened beside it. */
export function OpenChannel({ fleet, channel, statuses }: OpenChannelProps) {
  const { details } = route.useSearch();
  const chat = useChat(fleet.id);
  const view = useChannelView(chat, channel.name);

  const conversation =
    chat === null || view === null ? null : { fleet, channel, chat, view };

  const shown =
    conversation !== null && (details === "people" || details === "thread")
      ? details
      : null;

  return (
    <div className="@container relative flex min-h-0 flex-1">
      <div
        className={cn(
          "flex min-w-0 flex-1 flex-col",
          // A panel that covers the channel hides it from the keyboard too.
          shown !== null && "@max-md:invisible",
        )}
      >
        <ChannelColumn
          fleet={fleet}
          channel={channel}
          statuses={statuses}
          conversation={conversation}
          detailsShown={shown !== null}
        />
      </div>
      {conversation === null || shown === null ? null : (
        <DetailsPanel conversation={conversation} shown={shown} />
      )}
    </div>
  );
}
