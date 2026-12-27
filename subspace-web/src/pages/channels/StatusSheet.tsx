import { coverageOf } from "./coverage.ts";
import { NoStatus } from "./NoStatus.tsx";
import { openRequests } from "./requests.ts";
import { StatusAttention } from "./StatusAttention.tsx";
import { StatusNews } from "./StatusNews.tsx";
import { StatusOfficer } from "./StatusOfficer.tsx";
import { StatusRequests } from "./StatusRequests.tsx";
import { StatusSource } from "./StatusSource.tsx";

import type { ChannelStatus } from "@/integrations/channels/types.ts";
import type { Channel, FleetChannels } from "./channels.ts";

export interface StatusSheetProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly status: ChannelStatus;
  /** Every status of the fleet, which tell the channel that shows a request. */
  readonly statuses: readonly ChannelStatus[];
  /** False when the last refresh failed and this status is an earlier one. */
  readonly read: boolean;
}

/** A channel's status: who wrote it, what it needs from the person, and the news. */
export function StatusSheet({
  fleet,
  channel,
  status,
  statuses,
  read,
}: StatusSheetProps) {
  const { current } = status;
  const requests = openRequests([status]);
  const lead = requests[0];
  const coverage = coverageOf(status, read);

  if (coverage === "empty" && lead === undefined)
    return <NoStatus channel={channel} />;

  return (
    <article className="flex flex-col gap-5">
      {current === null ? null : (
        <StatusOfficer fleet={fleet} briefing={current} channel={channel} />
      )}
      <div className="flex flex-col gap-3">
        <StatusAttention
          coverage={coverage}
          requests={requests.length}
          read={read}
        />
        <StatusNews briefing={current} lead={lead} />
      </div>
      <StatusRequests requests={requests} />
      <StatusSource
        fleet={fleet}
        channel={channel}
        statuses={statuses}
        briefing={current}
        lead={lead}
      />
    </article>
  );
}
