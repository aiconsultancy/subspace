import { Link } from "@tanstack/react-router";

import { DateText } from "@/components/patterns/DateText.tsx";
import { Icon } from "@/components/patterns/Icon.tsx";

import { requestChannel } from "./channels.ts";
import { RequestHeading } from "./RequestHeading.tsx";

import type { ChannelRequest } from "@/integrations/channels/types.ts";
import type { FleetChannels } from "./channels.ts";

export interface RequestRowProps {
  readonly fleet: FleetChannels;
  readonly request: ChannelRequest;
}

/** One request in Comms; it opens the channel that asks. */
export function RequestRow({ fleet, request }: RequestRowProps) {
  const channel = requestChannel(fleet, request);

  return (
    <li className="border-b border-line">
      <Link
        to="/channels/$fleet/$channel"
        params={{ fleet: fleet.id, channel: channel.id }}
        className="flex gap-3 px-4 py-3.5 text-foreground hover:bg-foreground/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring md:px-5"
      >
        <Icon name="inbox" className="mt-0.5 shrink-0 text-primary" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <RequestHeading request={request} />
          <p className="text-[13px] break-words text-muted-foreground">
            {channel.name}
            {channel.officer === null ? null : ` · ${channel.officer}`}
          </p>
        </div>
        <p className="shrink-0 text-xs text-muted-foreground">
          <DateText value={request.createdAt} format="age" />
        </p>
      </Link>
    </li>
  );
}
