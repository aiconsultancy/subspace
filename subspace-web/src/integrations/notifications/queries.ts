import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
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

export function useUnreadCounts(filters: NotificationFilters = {}) {
  const { api } = useServices();

  return useQuery({
    queryKey: notificationKeys.counts(filters),
    queryFn: async ({ signal }) => fetchUnreadCounts(api, filters, signal),
    refetchInterval: (query) =>
      inboxReadDenied(query.state.error) ? false : refreshIntervalMs,
  });
}

export function inboxQuery(
  api: ApiClient,
  filters: NotificationFilters,
  unread: boolean,
) {
  return infiniteQueryOptions({
    queryKey: notificationKeys.list(filters, unread),
    queryFn: async ({ pageParam, signal }) =>
      fetchNotifications(api, filters, unread, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: (query) =>
      inboxReadDenied(query.state.error) ? false : refreshIntervalMs,
  });
}

export function useInbox(filters: NotificationFilters, unread: boolean) {
  const { api } = useServices();

  return useInfiniteQuery(inboxQuery(api, filters, unread));
}
