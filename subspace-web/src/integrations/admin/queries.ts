import { queryOptions, useQueries, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";

import { fetchInitiatives, fetchPeople, fetchRoster } from "./api.ts";
import { adminKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

/*
 * Administration acts on whole lists, so every query here is read afresh
 * whenever a page or drawer opens (stale at once), keeping the last read on
 * screen meanwhile.
 */

/** Every initiative that is not archived. */
export function initiativesQuery(api: ApiClient) {
  return queryOptions({
    queryKey: adminKeys.initiatives,
    queryFn: async () => fetchInitiatives(api),
    staleTime: 0,
  });
}

/** Everyone who has signed in; with their access when the API serves it. */
export function peopleQuery(api: ApiClient, withAccess: boolean) {
  return queryOptions({
    queryKey: [...adminKeys.people, withAccess ? "access" : "plain"] as const,
    queryFn: async () => fetchPeople(api, withAccess),
    staleTime: 0,
  });
}

/** One initiative's whole roster. */
export function rosterQuery(api: ApiClient, initiativeId: string) {
  return queryOptions({
    queryKey: adminKeys.roster(initiativeId),
    queryFn: async () => fetchRoster(api, initiativeId),
    staleTime: 0,
  });
}

export function useAdminInitiatives() {
  const { api } = useServices();

  return useQuery(initiativesQuery(api));
}

export function usePeople(withAccess: boolean, enabled = true) {
  const { api } = useServices();

  return useQuery({ ...peopleQuery(api, withAccess), enabled });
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
      void queryClient.invalidateQueries({ queryKey: adminKeys.all });
  });
}
