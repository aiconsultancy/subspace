import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";
import { useChannelView, useChat } from "@/integrations/chat/use-chats.ts";

import { countComms, messageCount } from "./comms-count.ts";
import { listRowClass } from "./list-row.ts";
import { requestCount } from "./requests.ts";
import { RowCount } from "./RowCount.tsx";

import type { Channel } from "./channels.ts";
import type { FleetMessage } from "./use-comms.ts";

export interface ChannelRowProps {
  readonly fleetId: string;
  readonly channel: Channel;
  readonly requests: number;
  /** The mentions and replies in it. */
  readonly messages: readonly FleetMessage[];
}

/** One channel in the list: whether anything is unread, and what waits for the person. */
export function ChannelRow({
  fleetId,
  channel,
  requests,
  messages,
}: ChannelRowProps) {
  const count = countComms(requests, messages);
  const view = useChannelView(useChat(fleetId), channel.name);
  const unread = (view?.unread ?? 0) > 0 || count.messages > 0;

  return (
    <li>
      <Link
        to="/channels/$fleet/$channel"
        params={{ fleet: fleetId, channel: channel.id }}
        activeOptions={{ includeSearch: false }}
        className={cn(
          listRowClass,
          "pl-4",
          unread && "font-semibold text-strong",
        )}
      >
        {channel.kind === "ship" ? (
          <Icon name="captain" className="shrink-0 text-tone-blue" />
        ) : (
          <span
            aria-hidden="true"
            className="w-4 font-normal text-muted-foreground"
          >
            #
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{channel.label}</span>
        {unread ? <span className="sr-only">, unread</span> : null}
        <RowCount
          count={count.messages}
          sign="@"
          words={messageCount(count.messages)}
        />
        <RowCount count={count.requests} words={requestCount(count.requests)} />
      </Link>
    </li>
  );
}
