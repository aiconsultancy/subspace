import { AskOfficer } from "./AskOfficer.tsx";
import { RequestHeading } from "./RequestHeading.tsx";
import { RequestLink } from "./RequestLink.tsx";
import { StatusHeadline } from "./StatusHeadline.tsx";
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
  readonly lead: ChannelRequest | undefined;
}

/**
 * The request a status leads with, what the officer wrote, and what the
 * person can do about both.
 */
export function StatusNews({
  fleet,
  channel,
  briefing,
  lead,
}: StatusNewsProps) {
  return (
    <>
      {lead === undefined ? (
        <StatusHeadline
          text={briefing?.headline ?? "Waiting for the first briefing"}
        />
      ) : (
        <RequestHeading request={lead} lead />
      )}
      {briefing === null ? null : (
        <>
          {lead === undefined ? null : <StatusText text={briefing.headline} />}
          <StatusText text={briefing.body} />
          <StatusText text={briefing.nextStep} />
        </>
      )}
      <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
        {lead === undefined ? null : (
          <RequestLink request={lead} variant="default" />
        )}
        {briefing === null ? null : (
          <AskOfficer
            fleet={fleet}
            channel={channel}
            revision={briefing.revision}
          />
        )}
      </div>
    </>
  );
}
