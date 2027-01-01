import {
  infiniteQueryOptions,
  queryOptions,
  useInfiniteQuery,
  useQueries,
  useQuery,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useBadgeInterval } from "@/integrations/live/hooks.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { channelKeys } from "./keys.ts";

import type { UseQueryResult } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { ChannelStatus } from "./types.ts";

/** How long the last good statuses stay on screen while refreshes fail. */
const retentionMs = 10 * 60_000;

/** An officer's lease, and five seconds as the local clock can be a little ahead. */
const leaseMs = 185_000;

/** How soon a history without the channel's last status is read again. */
const catchUpMs = 5000;

function channelStatusesQuery(api: ApiClient, fleetId: string) {
  return queryOptions({
    queryKey: channelKeys.statuses(fleetId),
    // Offline, a read must fail and not wait: old statuses may not pass as current.
    networkMode: "always",
    queryFn: async ({ signal }) => {
      const { items } = await api.unwrap(
        api.client.GET("/api/v1/fleets/{fleetId}/channel-statuses", {
          params: { path: { fleetId } },
          signal,
        }),
      );

      return items;
    },
  });
}

/** A fleet's statuses as last read. */
export interface FleetStatuses extends Pick<
  UseQueryResult,
  "dataUpdatedAt" | "isFetched" | "isPending"
> {
  /** Undefined while loading, after a refusal, and once they are too old. */
  readonly items: readonly ChannelStatus[] | undefined;
  /** Why the last read failed; the items are then from an earlier one. */
  readonly error: Error | null;
  readonly refetch: () => unknown;
}

/** A failure that says nothing about the statuses themselves. */
function passes(error: Error) {
  return (
    isApiError(error, "network") ||
    isApiError(error, "unavailable") ||
    isApiError(error, "server")
  );
}

function keepResult({
  error,
  errorUpdatedAt,
  dataUpdatedAt,
}: Pick<UseQueryResult, "error" | "errorUpdatedAt" | "dataUpdatedAt">) {
  return (
    error === null ||
    (passes(error) && errorUpdatedAt - dataUpdatedAt < retentionMs)
  );
}

/** How many requests wait in each fleet that the person operates, in one read. */
export function channelRequestCountsQuery(api: ApiClient) {
  return queryOptions({
    queryKey: channelKeys.counts,
    networkMode: "always",
    queryFn: async ({ signal }) => {
      const { items } = await api.unwrap(
        api.client.GET("/api/v1/me/channel-request-counts", { signal }),
      );

      return items;
    },
  });
}

/** One request for the rail, refreshed by the same events as full statuses. */
export function useChannelRequestCounts(enabled: boolean, refreshMs: number) {
  const { api } = useServices();

  const interval = useBadgeInterval(refreshMs);

  const result = useQuery({
    ...channelRequestCountsQuery(api),
    enabled,
    refetchInterval: ({
      state,
    }: {
      state: { error: Error | null; dataUpdatedAt: number };
    }) => {
      if (state.error || !state.dataUpdatedAt || interval === refreshMs)
        return refreshMs;

      return Math.max(1000, state.dataUpdatedAt + interval - Date.now());
    },
  });

  return {
    pending: result.isPending,
    updatedAt: result.dataUpdatedAt,
    items: keepResult(result) ? result.data : undefined,
  };
}

function fleetStatuses({
  data,
  dataUpdatedAt,
  error,
  errorUpdatedAt,
  isFetched,
  isPending,
  refetch,
}: UseQueryResult<ChannelStatus[]>): FleetStatuses {
  const kept = keepResult({ error, errorUpdatedAt, dataUpdatedAt });

  return {
    items: kept ? data : undefined,
    dataUpdatedAt,
    error,
    isFetched,
    isPending,
    refetch,
  };
}

/**
 * How long until a fleet's statuses, read at `readAt`, need another read. A
 * stopped officer sends no event when its three-minute lease expires. Count
 * from the read: a render restarts the timer and must not postpone it.
 */
export function statusInterval(
  items: readonly Pick<ChannelStatus, "checkedAt" | "freshness">[] | undefined,
  interval: number,
  readAt: number,
) {
  let delay = interval;

  for (const item of items ?? []) {
    if (!item.checkedAt || item.freshness === "unverified") continue;

    const remaining = Date.parse(item.checkedAt) + leaseMs - readAt;

    // A confirmed lease has time left, and never more than a whole one: what
    // says otherwise is the local clock, ahead or behind.
    delay = Math.min(
      delay,
      remaining > 0 ? Math.max(15_000, remaining) : leaseMs,
      leaseMs,
    );
  }

  return Math.max(1000, readAt + delay - Date.now());
}

/**
 * The statuses of every channel in these fleets, by fleet. Callers share one
 * read per fleet: the shortest `refreshMs` on screen sets the pace, and
 * nothing is read while the page is hidden. While the stream sends the counts,
 * a fleet is read only when one of its leases ends: `useStatusCheck` covers
 * the rest.
 */
export function useChannelStatuses(
  fleetIds: readonly string[],
  refreshMs: number,
  enabled = true,
): ReadonlyMap<string, FleetStatuses> {
  const { api } = useServices();

  const interval = useBadgeInterval(refreshMs);

  return useQueries({
    queries: fleetIds.map((fleetId) => ({
      ...channelStatusesQuery(api, fleetId),
      enabled,
      refetchInterval: ({
        state,
      }: {
        state: {
          error: Error | null;
          data: ChannelStatus[] | undefined;
          dataUpdatedAt: number;
        };
      }) =>
        state.error === null && state.dataUpdatedAt && interval > refreshMs
          ? statusInterval(state.data, Infinity, state.dataUpdatedAt)
          : refreshMs,
    })),
    combine: (results) =>
      new Map(
        fleetIds.flatMap((fleetId, index) => {
          const result = results[index];

          return result === undefined ? [] : [[fleetId, fleetStatuses(result)]];
        }),
      ),
  });
}

function channelHistoryQuery(
  api: ApiClient,
  fleetId: string,
  shipId: string | null,
) {
  return infiniteQueryOptions({
    queryKey: channelKeys.history(fleetId, shipId),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      api.unwrap(
        api.client.GET("/api/v1/fleets/{fleetId}/channel-status", {
          params: {
            path: { fleetId },
            query: {
              ...(shipId !== null && { shipId }),
              ...(pageParam !== undefined && { before: pageParam }),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: ({ nextBefore }) => nextBefore?.toString(),
  });
}

/**
 * The revisions before `revision`, the channel's current one, newest first.
 * A new current revision puts the last one into the history, so every loaded
 * page is read again, until the history has caught up. The old pages stay
 * until all the new ones are in, so nobody loses their place and pages of two
 * histories never mix.
 */
export function useChannelHistory(
  fleetId: string,
  shipId: string | null,
  revision: number | null,
) {
  const { api } = useServices();

  return useInfiniteQuery({
    ...channelHistoryQuery(api, fleetId, shipId),
    refetchInterval: ({ state: { data } }) =>
      data === undefined ||
      (data.pages[0]?.current?.revision ?? null) === revision
        ? false
        : catchUpMs,
  });
}
