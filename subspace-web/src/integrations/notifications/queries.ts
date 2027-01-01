import {
  queryOptions,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useBadgeInterval } from "@/integrations/live/hooks.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { fetchNotifications, fetchUnreadCounts } from "./api.ts";
import { notificationKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { NotificationFilters } from "./types.ts";

const refreshIntervalMs = 60_000;

/** A refused or removed inbox cannot keep showing its previously loaded rows. */
export function inboxReadDenied(error: unknown) {
  return (
    isApiError(error) &&
    (error.kind === "forbidden" ||
      error.kind === "accessRequired" ||
      error.kind === "notFound" ||
      error.kind === "unauthorised")
  );
}

function refreshAfter(error: unknown, interval: number) {
  if (inboxReadDenied(error)) return false;

  return error === null ? interval : refreshIntervalMs;
}

export function unreadCountsQuery(
  api: ApiClient,
  filters: NotificationFilters = {},
  interval = refreshIntervalMs,
) {
  return queryOptions({
    queryKey: notificationKeys.counts(filters),
    meta: { live: true },
    queryFn: async ({ signal }) => fetchUnreadCounts(api, filters, signal),
    refetchInterval: (query) => refreshAfter(query.state.error, interval),
  });
}

export function useUnreadCounts(filters: NotificationFilters = {}) {
  const { api } = useServices();

  const interval = useBadgeInterval(refreshIntervalMs);

  return useQuery(unreadCountsQuery(api, filters, interval));
}

export function useInbox(filters: NotificationFilters, unread: boolean) {
  const { api } = useServices();

  const interval = useBadgeInterval(refreshIntervalMs);

  return useInfiniteQuery({
    queryKey: notificationKeys.list(filters, unread),
    queryFn: async ({ pageParam, signal }) =>
      fetchNotifications(api, filters, unread, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: (query) => refreshAfter(query.state.error, interval),
  });
}
