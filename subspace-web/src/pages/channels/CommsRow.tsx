import { Link } from "@tanstack/react-router";

import { DateText } from "@/components/patterns/DateText.tsx";

import type { ReactNode } from "react";
import type { ChannelSearch } from "./channel-search.ts";
import type { Channel } from "./channels.ts";

export interface CommsRowProps {
  readonly fleetId: string;
  /** The channel it opens. */
  readonly channel: Channel;
  /** What to show there; the channel's own first page by default. */
  readonly search?: ChannelSearch;
  readonly onOpen?: () => void;
  readonly icon: ReactNode;
  /** Who asks or writes. */
  readonly from: string | null;
  /** When, as an ISO timestamp. */
  readonly time: string;
  readonly children: ReactNode;
}

/** The frame of every row in Comms, which is one link. */
export function CommsRow({
  fleetId,
  channel,
  search,
  onOpen,
  icon,
  from,
  time,
  children,
}: CommsRowProps) {
  return (
    <li className="border-b border-line">
      <Link
        to="/channels/$fleet/$channel"
        params={{ fleet: fleetId, channel: channel.id }}
        search={search ?? {}}
        onClick={onOpen}
        className="flex gap-3 px-4 py-3.5 text-foreground hover:bg-foreground/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring md:px-5"
      >
        <span className="mt-0.5 shrink-0">{icon}</span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {children}
          <p className="text-[13px] wrap-anywhere text-muted-foreground">
            {channel.name}
            {from === null ? null : ` · ${from}`}
          </p>
        </div>
        <p className="shrink-0 font-mono text-xs text-muted-foreground">
          <DateText value={time} format="age" />
        </p>
      </Link>
    </li>
  );
}
