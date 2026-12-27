import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";

import { listRowClass } from "./list-row.ts";
import { RequestCount } from "./RequestCount.tsx";

import type { Channel } from "./channels.ts";

export interface ChannelRowProps {
  readonly fleetId: string;
  readonly channel: Channel;
  readonly requests: number;
}

/** One channel in the list, with how many requests it holds for the person. */
export function ChannelRow({ fleetId, channel, requests }: ChannelRowProps) {
  return (
    <li>
      <Link
        to="/channels/$fleet/$channel"
        params={{ fleet: fleetId, channel: channel.id }}
        activeOptions={{ includeSearch: false }}
        className={cn(listRowClass, "pl-4")}
      >
        {channel.kind === "ship" ? (
          <Icon name="captain" className="shrink-0 text-tone-blue" />
        ) : (
          <span aria-hidden="true" className="w-4 text-muted-foreground">
            #
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{channel.label}</span>
        <RequestCount count={requests} />
      </Link>
    </li>
  );
}
