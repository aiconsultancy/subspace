import { AskOfficer } from "./AskOfficer.tsx";
import { StatusHeadline } from "./StatusHeadline.tsx";
import { StatusRequests } from "./StatusRequests.tsx";
import { StatusText } from "./StatusText.tsx";

import type {
  ChannelBriefing,
  ChannelRequest,
} from "@/integrations/channels/types.ts";
import type { Channel, FleetChannels } from "./channels.ts";

export interface StatusNewsProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly briefing: ChannelBriefing | null;
  readonly requests: readonly ChannelRequest[];
}

/** Requests can change independently of the officer's briefing. */
export function StatusNews({
  fleet,
  channel,
  briefing,
  requests,
}: StatusNewsProps) {
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        <StatusHeadline text={briefing?.headline ?? "No briefing available"} />
        {briefing === null ? null : <StatusText text={briefing.body} />}
      </div>
      <StatusRequests requests={requests} />
      {briefing === null ? null : (
        <div className="flex flex-col items-start gap-3 empty:hidden">
          <StatusText text={briefing.nextStep} />
          <AskOfficer
            fleet={fleet}
            channel={channel}
            revision={briefing.revision}
          />
        </div>
      )}
    </div>
  );
}
