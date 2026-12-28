import { Avatar } from "@/components/patterns/Avatar.tsx";
import { DateText } from "@/components/patterns/DateText.tsx";

import { officerRank } from "./channels.ts";
import { RankPill } from "./RankPill.tsx";

import type { ChannelBriefing } from "@/integrations/channels/types.ts";
import type { Channel } from "./channels.ts";

export interface StatusOfficerProps {
  readonly briefing: ChannelBriefing;
  readonly channel: Channel;
}

/** Who wrote a status, their rank, and when. */
export function StatusOfficer({ briefing, channel }: StatusOfficerProps) {
  return (
    <div className="flex items-center gap-3">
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
  );
}
