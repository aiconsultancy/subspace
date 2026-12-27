import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { channelKeys } from "@/integrations/channels/keys.ts";
import { useChannelStatuses } from "@/integrations/channels/queries.ts";
import { operatedFleetsQuery } from "@/integrations/fleets/queries.ts";
import { useActivityRefresh } from "@/integrations/live/activity.ts";
import { openRequests, requestCount } from "@/pages/channels/requests.ts";

import { RailBadge } from "./RailBadge.tsx";
import { RailItem } from "./RailItem.tsx";

/** How often the count is read; an open Channels page reads more often. */
const refreshMs = 60_000;

/** Channels, for those who command or administer a fleet, with what needs them. */
export function ChannelsRailItem({
  active,
  collapsed,
  onNavigate,
}: {
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly onNavigate: () => void;
}) {
  const { api } = useServices();
  const { data: fleetIds = [] } = useQuery(operatedFleetsQuery(api));
  const statuses = useChannelStatuses(fleetIds, refreshMs);

  useActivityRefresh(channelKeys.allStatuses);

  if (fleetIds.length === 0) return null;

  let requests = 0;

  for (const { items } of statuses.values())
    requests += openRequests(items ?? []).length;

  return (
    <RailItem
      collapsed={collapsed}
      onNavigate={onNavigate}
      to="/channels"
      label="Channels"
      icon="channels"
      active={active}
      badge={
        requests > 0 ? (
          <RailBadge label={requests === 1 ? "request" : "requests"}>
            {requests}
          </RailBadge>
        ) : undefined
      }
      collapsedLabel={
        requests > 0 ? `Channels ${requestCount(requests)}` : undefined
      }
    />
  );
}
