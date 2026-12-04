import {
  infiniteQueryOptions,
  queryOptions,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { fetchDailyUpdates, fetchInitiatives } from "./api.ts";
import { initiativeKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

/** Every readable initiative: names, parents, paths and the person's access. */
export function initiativesQuery(api: ApiClient) {
  return queryOptions({
    queryKey: initiativeKeys.list,
    queryFn: async () => fetchInitiatives(api),
  });
}

export function useInitiatives() {
  const { api } = useServices();

  return useQuery(initiativesQuery(api));
}

/** An initiative's daily briefings, ten at a time, newest first. */
export function dailyUpdatesQuery(api: ApiClient, initiativeId: string) {
  return infiniteQueryOptions({
    queryKey: initiativeKeys.dailyUpdates(initiativeId),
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
