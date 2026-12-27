import { Avatar } from "@/components/patterns/Avatar.tsx";
import { DateText } from "@/components/patterns/DateText.tsx";

import { AskOfficer } from "./AskOfficer.tsx";
import { officerRank } from "./channels.ts";
import { RankPill } from "./RankPill.tsx";

import type { ChannelBriefing } from "@/integrations/channels/types.ts";
import type { Channel, FleetChannels } from "./channels.ts";

export interface StatusOfficerProps {
  readonly fleet: FleetChannels;
  readonly briefing: ChannelBriefing;
  readonly channel: Channel;
}

/** Who wrote a status, their rank and when, and a way to ask them about it. */
export function StatusOfficer({
  fleet,
  briefing,
  channel,
}: StatusOfficerProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <Avatar name={briefing.author} kind="agent" size="lg" decorative />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2">
            <strong className="font-semibold break-words text-strong">
              {briefing.author}
            </strong>
            <RankPill rank={officerRank(channel)} />
          </p>
          <p className="text-[13px] text-muted-foreground">
            Updated <DateText value={briefing.updatedAt} format="datetime" />
          </p>
        </div>
      </div>
      <AskOfficer
        fleet={fleet}
        channel={channel}
        revision={briefing.revision}
      />
    </div>
  );
}
