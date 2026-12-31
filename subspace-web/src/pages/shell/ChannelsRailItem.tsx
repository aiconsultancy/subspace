import { useLocation } from "@tanstack/react-router";
import { channelKeys } from "@/integrations/channels/keys.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  affectsChannelStatuses,
  affectsRequestCount,
  useActivityRefresh,
} from "@/integrations/live/activity.ts";
import { useObservedFleets } from "@/pages/channels/crew/use-observed-fleets.ts";
import { commsCountText } from "@/pages/channels/comms-count.ts";
import { useAllComms } from "@/pages/channels/use-all-comms.ts";

import { RailBadge } from "./RailBadge.tsx";
import { RailItem } from "./RailItem.tsx";

/** Channels for fleet operators and the crew diffs available to observers. */
export function ChannelsRailItem({
  active,
  collapsed,
  onNavigate,
  to,
  title,
}: {
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly onNavigate: () => void;
  readonly to: string;
  readonly title: string;
}) {
  // Home and Channels already read the actions. Share those reads and
  // their faster refresh cadence while either page is mounted.
  const detailed = useLocation({
    select: ({ pathname }) =>
      pathname === "/" || pathname.startsWith("/channels"),
  });

  const count = useAllComms(detailed);
  const { me } = useIdentity();
  const { hasEntry } = useObservedFleets(me.userId);

  useActivityRefresh(
    channelKeys.allStatuses,
    detailed ? affectsChannelStatuses : affectsRequestCount,
  );

  if (!hasEntry) return null;

  if (count === null)
    return (
      <RailItem
        collapsed={collapsed}
        onNavigate={onNavigate}
        to={to}
        label={title}
        icon="channels"
        active={active}
      />
    );

  const { requests, messages, total } = count;
  const words = commsCountText(count);
  const requestsOnly = requests === 1 ? "request" : "requests";

  return (
    <RailItem
      collapsed={collapsed}
      onNavigate={onNavigate}
      to={to}
      label={title}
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
      collapsedLabel={total > 0 ? `${title} ${words}` : undefined}
    />
  );
}
