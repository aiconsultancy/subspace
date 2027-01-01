import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { channelKeys } from "@/integrations/channels/keys.ts";
import { channelRequestCountsQuery } from "@/integrations/channels/queries.ts";
import { badgeRecoveryMs } from "@/integrations/live/hooks.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";

import { openRequests } from "./requests.ts";

import type { ChannelStatus } from "@/integrations/channels/types.ts";

/**
 * In case the stream lost a change, compares the statuses on Home and Channels
 * with the counts every two minutes, and reads only the fleets that differ.
 */
export function useStatusCheck(enabled: boolean) {
  const { api, live } = useServices();

  useQuery({
    queryKey: ["channel-status-check"],
    enabled,
    // The first check comes after two minutes.
    initialData: null,
    staleTime: Infinity,
    refetchInterval: badgeRecoveryMs,
    queryFn: async ({ client }) => {
      const counts = live.hasBadges()
        ? await client.query({
            ...channelRequestCountsQuery(api),
            staleTime: 0,
          })
        : [];

      for (const { fleetId, count } of counts) {
        const queryKey = channelKeys.statuses(fleetId);

        const statuses =
          client.getQueryData<readonly ChannelStatus[]>(queryKey);

        if (statuses && openRequests(statuses).length !== count)
          refreshReads(client, { queryKey });
      }

      return null;
    },
  });
}
