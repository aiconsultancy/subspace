import { coverageOf } from "./coverage.ts";
import { NoStatus } from "./NoStatus.tsx";
import { openRequests } from "./requests.ts";
import { StatusAttention } from "./StatusAttention.tsx";
import { StatusNews } from "./StatusNews.tsx";
import { StatusOfficer } from "./StatusOfficer.tsx";
import { StatusSource } from "./StatusSource.tsx";

import type { ChannelStatus } from "@/integrations/channels/types.ts";
import type { Channel, FleetChannels } from "./channels.ts";

export interface StatusSheetProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly status: ChannelStatus;
  /** False when the last refresh failed and this status is an earlier one. */
  readonly read: boolean;
}

/** A channel's status: the officer's briefing, open requests and next step. */
export function StatusSheet({
  fleet,
  channel,
  status,
  read,
}: StatusSheetProps) {
  const { current } = status;
  const requests = openRequests([status]);
  const lead = requests[0];
  const coverage = coverageOf(status, read);

  if (coverage === "empty" && lead === undefined)
    return (
      <NoStatus channel={channel} initial={status.freshness === "empty"} />
    );

  return (
    <article className="flex flex-col gap-5">
      {current === null ? null : (
        <StatusOfficer
          briefing={current}
          channel={channel}
          checkedAt={status.checkedAt ?? undefined}
          unchanged={coverage === "current" || coverage === "unconfirmed"}
        />
      )}
      <div className="flex flex-col gap-3">
        <StatusAttention coverage={coverage} requests={requests.length} />
        <StatusNews
          fleet={fleet}
          channel={channel}
          briefing={current}
          requests={requests}
        />
      </div>
      <StatusSource
        fleet={fleet}
        channel={channel}
        briefing={current}
        lead={lead}
      />
    </article>
  );
}
