import {
  infiniteQueryOptions,
  queryOptions,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";

import { fetchDailyUpdates, fetchInitiative, fetchInitiatives } from "./api.ts";
import { initiativeKeys } from "./keys.ts";
import {
  initiativeArchiveKey,
  initiativeDailyUpdatesKey,
  initiativeListKey,
} from "./page-keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

/** Every readable initiative: names, parents, paths and the person's access. */
export function initiativesQuery(api: ApiClient, includeArchived = false) {
  return queryOptions({
    queryKey: includeArchived ? initiativeArchiveKey : initiativeListKey,
    queryFn: async () => fetchInitiatives(api, includeArchived),
  });
}

/**
 * Every readable initiative. `fresh` reads them again whenever the page
 * opens, for the administration pages, which act on the whole list.
 */
export function useInitiatives({
  fresh = false,
  includeArchived = false,
  enabled = true,
}: {
  readonly fresh?: boolean;
  readonly includeArchived?: boolean;
  readonly enabled?: boolean;
} = {}) {
  const { api } = useServices();

  return useQuery({
    ...initiativesQuery(api, includeArchived),
    enabled,
    ...(fresh && { staleTime: 0 }),
  });
}

/** Re-read both active and archived lists after a gap in live updates. */
export function useInitiativeDirectory() {
  const client = useQueryClient();

  useLiveRefresh([], () => {
    void client.invalidateQueries({ queryKey: initiativeKeys.all });
  });

  return useInitiatives({ fresh: true });
}

export function useInitiative(id: string) {
  const { api } = useServices();

  return useQuery({
    queryKey: initiativeKeys.detail(id),
    queryFn: async () => fetchInitiative(api, id),
  });
}

/** An initiative's daily briefings, ten at a time, newest first. */
export function dailyUpdatesQuery(api: ApiClient, initiativeId: string) {
  return infiniteQueryOptions({
    queryKey: initiativeDailyUpdatesKey(initiativeId),
    queryFn: async ({ pageParam }) =>
      fetchDailyUpdates(api, initiativeId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextBefore,
  });
}

export function useDailyUpdates(initiativeId: string) {
  const { api } = useServices();

  return useInfiniteQuery(dailyUpdatesQuery(api, initiativeId));
}
