import { useState } from "react";

import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";

import { ChannelHeading } from "./ChannelHeading.tsx";
import { isShown, unfiltered } from "./comms-filter.ts";
import { CommsFilters } from "./CommsFilters.tsx";
import { CommsRows } from "./CommsRows.tsx";
import { CommsState } from "./CommsState.tsx";
import { MarkAllRead } from "./MarkAllRead.tsx";
import { useChannels } from "./use-channels.ts";
import { useCommsMessages } from "./use-comms.ts";

/** Everything for the person in the listed fleets: requests, mentions and replies. */
export function CommsPage() {
  const channels = useChannels();
  const [filter, setFilter] = useState(unfiltered);
  const { listed = [], statuses } = channels;
  const messages = useCommsMessages(listed);

  const withRequests = filter.kind === "all";
  const requests = withRequests ? channels.requests : [];
  const shown = messages.filter((message) => isShown(filter, message));

  return (
    <>
      <ChannelHeading name="Comms">
        <MarkAllRead messages={messages} />
      </ChannelHeading>
      <CommsFilters filter={filter} onChange={setFilter} />
      <ScrollRegion
        label="Comms"
        className="relative min-h-0 flex-1 overflow-y-auto"
      >
        <CommsState
          fleets={listed}
          reads={
            withRequests
              ? listed.flatMap(({ id }) => statuses.get(id) ?? [])
              : []
          }
          empty={requests.length + shown.length === 0}
        />
        <CommsRows requests={requests} messages={shown} />
      </ScrollRegion>
    </>
  );
}
