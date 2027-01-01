import { focusManager } from "@tanstack/react-query";
import { useEffect } from "react";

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
  const { api, live, queryClient } = useServices();

  useEffect(() => {
    if (!enabled) return;

    const check = async () => {
      if (!live.hasBadges() || !focusManager.isFocused()) return;

      const counts = await queryClient.query({
        ...channelRequestCountsQuery(api),
        staleTime: 0,
      });

      for (const { fleetId, count } of counts) {
        const queryKey = channelKeys.statuses(fleetId);

        const statuses =
          queryClient.getQueryData<readonly ChannelStatus[]>(queryKey);

        if (statuses && openRequests(statuses).length !== count)
          refreshReads(queryClient, { queryKey });
      }
    };

    const timer = setInterval(() => {
      // The next check makes up for one that fails.
      void Promise.allSettled([check()]);
    }, badgeRecoveryMs);

    return () => {
      clearInterval(timer);
    };
  }, [api, enabled, live, queryClient]);
}
