import { AskOfficer } from "./AskOfficer.tsx";
import { coverageOf } from "./coverage.ts";
import { NoStatus } from "./NoStatus.tsx";
import { openRequests } from "./requests.ts";
import { StatusNews } from "./StatusNews.tsx";
import { StatusRequests } from "./StatusRequests.tsx";
import { StatusSource } from "./StatusSource.tsx";
import { StatusText } from "./StatusText.tsx";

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
      <StatusNews
        channel={channel}
        status={status}
        coverage={coverage}
        requestCount={requests.length}
      />
      <StatusRequests requests={requests} />
      {current === null ? null : (
        <div className="flex flex-col items-start gap-3 empty:hidden">
          <StatusText text={current.nextStep} />
          <AskOfficer
            fleet={fleet}
            channel={channel}
            revision={current.revision}
          />
        </div>
      )}
      <StatusSource
        fleet={fleet}
        channel={channel}
        briefing={current}
        lead={lead}
      />
    </article>
  );
}
