import { Icon } from "@/components/patterns/Icon.tsx";

import { CommsRow } from "./CommsRow.tsx";
import { RequestHeading } from "./RequestHeading.tsx";

import type { ChannelRequest } from "@/integrations/channels/types.ts";
import type { Channel } from "./channels.ts";

export interface RequestRowProps {
  readonly fleetId: string;
  /** The channel that shows the request. */
  readonly channel: Channel;
  readonly request: ChannelRequest;
}

/** One request in Comms; it opens the channel that asks. */
export function RequestRow({ fleetId, channel, request }: RequestRowProps) {
  return (
    <CommsRow
      fleetId={fleetId}
      channel={channel}
      icon={<Icon name="inbox" className="text-primary" />}
      from={channel.officer}
      time={request.createdAt}
    >
      <RequestHeading request={request} />
    </CommsRow>
  );
}
