import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";

import { requestChannel } from "./channels.ts";

import type {
  ChannelBriefing,
  ChannelRequest,
  ChannelStatus,
} from "@/integrations/channels/types.ts";
import type { Channel, FleetChannels } from "./channels.ts";

const linkClass =
  "inline-flex min-h-7 items-center gap-1.5 rounded-sm hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring max-md:min-h-11";

export interface StatusSourceProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly statuses: readonly ChannelStatus[];
  readonly briefing: ChannelBriefing | null;
  /** The request the status leads with. */
  readonly lead: ChannelRequest | undefined;
}

/** The other channel with the same news: Starbase for a ship, the asking ship for Starbase. */
function counterpartOf({ fleet, channel, statuses, lead }: StatusSourceProps) {
  if (channel.kind === "ship")
    return { id: fleet.starbase.id, label: "View Starbase" };

  const source = lead && requestChannel(fleet, statuses, lead);

  return source?.kind === "ship"
    ? { id: source.id, label: source.name }
    : undefined;
}

/** The foot of a status: its revision, which opens the history, and its counterpart. */
export function StatusSource(props: StatusSourceProps) {
  const { fleet, briefing } = props;
  const counterpart = counterpartOf(props);

  if (briefing === null && counterpart === undefined) return null;

  return (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 border-t border-line pt-2.5 text-[13px] text-muted-foreground">
      {briefing === null ? null : (
        <Link
          to="."
          search={(previous) => ({ ...previous, tab: "history" })}
          className={linkClass}
        >
          <Icon name="clock" className="shrink-0" />
          {`Revision ${briefing.revision}${briefing.generated ? " · Generated" : ""}`}
        </Link>
      )}
      {counterpart === undefined ? null : (
        <Link
          to="/channels/$fleet/$channel"
          params={{ fleet: fleet.id, channel: counterpart.id }}
          className={cn(linkClass, "ml-auto min-w-0")}
        >
          <span className="min-w-0 break-words">{counterpart.label}</span>
          <Icon name="arrowRight" className="shrink-0" />
        </Link>
      )}
    </div>
  );
}
