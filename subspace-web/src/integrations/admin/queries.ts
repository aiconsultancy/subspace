import { queryOptions, useQueries, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { peopleKeys } from "@/integrations/people/keys.ts";

import { fetchProjectRoster, fetchRoster } from "./api.ts";
import { adminKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

/*
 * Administration acts on whole lists, so its reads are fresh whenever a
 * page or drawer opens (stale at once), keeping the last read on screen
 * meanwhile. Initiatives and people come from their own areas.
 */

/** One initiative's whole roster. */
export function rosterQuery(api: ApiClient, initiativeId: string) {
  return queryOptions({
    queryKey: adminKeys.roster(initiativeId),
    queryFn: async () => fetchRoster(api, initiativeId),
    staleTime: 0,
  });
}

/** The rosters of several initiatives, in the order given. */
export function useRosters(initiativeIds: readonly string[]) {
  const { api } = useServices();

  return useQueries({
    queries: initiativeIds.map((id) => rosterQuery(api, id)),
  });
}

/**
 * Reads every administration list again after the live stream reconnects,
 * when changes may have been missed. Access changes are handled by the
 * shell, which reloads every query.
 */
export function useAdminLiveRefresh() {
  const { queryClient } = useServices();

  useLiveRefresh([], (change) => {
    if (change === null)
      for (const queryKey of [
        adminKeys.all,
        initiativeKeys.all,
        peopleKeys.all,
      ])
        void queryClient.invalidateQueries({ queryKey });
  });
}

export function useProjectRoster(id: string) {
  const { api } = useServices();

  return useQuery({
    queryKey: adminKeys.projectRoster(id),
    queryFn: async () => fetchProjectRoster(api, id),
    enabled: id !== "",
    staleTime: 0,
  });
}
