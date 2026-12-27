import { channelKeys } from "@/integrations/channels/keys.ts";
import { useActivityRefresh } from "@/integrations/live/activity.ts";
import { commsCountText } from "@/pages/channels/comms-count.ts";
import { useAllComms } from "@/pages/channels/use-all-comms.ts";

import { RailBadge } from "./RailBadge.tsx";
import { RailItem } from "./RailItem.tsx";

/** Channels, for those who command or administer a fleet, with what waits for them. */
export function ChannelsRailItem({
  active,
  collapsed,
  onNavigate,
}: {
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly onNavigate: () => void;
}) {
  const count = useAllComms();

  useActivityRefresh(channelKeys.allStatuses);

  if (count === null) return null;

  const { requests, messages, total } = count;
  const words = commsCountText(count);
  const requestsOnly = requests === 1 ? "request" : "requests";

  return (
    <RailItem
      collapsed={collapsed}
      onNavigate={onNavigate}
      to="/channels"
      label="Channels"
      icon="channels"
      active={active}
      badge={
        total > 0 ? (
          <RailBadge
            label={messages === 0 ? requestsOnly : `waiting: ${words}`}
          >
            {total}
          </RailBadge>
        ) : undefined
      }
      collapsedLabel={total > 0 ? `Channels ${words}` : undefined}
    />
  );
}
