import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { channelKeys } from "@/integrations/channels/keys.ts";
import { useChannelStatuses } from "@/integrations/channels/queries.ts";
import {
  fleetDirectoryQuery,
  operatedFleetsQuery,
} from "@/integrations/fleets/queries.ts";
import {
  affectsChannelStatuses,
  useActivityRefresh,
} from "@/integrations/live/activity.ts";
import { operatedChannels } from "@/pages/channels/channels.ts";
import { fleetRequests } from "@/pages/channels/use-channels.ts";

import { useReadRefused, useRefusedReads } from "./use-read-refused.ts";

import type { FleetRequest } from "@/pages/channels/use-channels.ts";

/** As often as the menu reads the fleets' statuses for its count. */
const refreshMs = 60_000;

/**
 * What the person's fleets ask, by the request's ID: a decision that several
 * fleets ask for shows once. One that left the person's own list, at the time
 * in `leftAt`, may be answered, so it waits for a later status.
 */
export function useFleetRequests(leftAt: ReadonlyMap<string, number>) {
  const { api } = useServices();

  const operated = useQuery(operatedFleetsQuery(api));
  const operatedIds = operated.data?.map(({ id }) => id) ?? [];

  const directory = useQuery({
    ...fleetDirectoryQuery(api),
    // This is everyone's home page, and most people operate no fleet.
    enabled: operatedIds.length > 0,
  });

  const statuses = useChannelStatuses(operatedIds, refreshMs);

  // The menu does the same, but its entry loads later than this page.
  useActivityRefresh(channelKeys.allStatuses, affectsChannelStatuses);

  const fleets = operatedChannels(
    directory.data ?? [],
    operated.data ?? [],
    statuses,
  );

  const rolesRefused = useReadRefused(
    operatedFleetsQuery(api).queryKey,
    operated,
  );

  // The API can refuse the statuses of a fleet the person operates, for good,
  // when they can read none of its projects.
  const refused = useRefusedReads(
    new Map(
      Array.from(statuses, ([id, { error, isPending }]) => [
        id,
        { error, isPending, queryKey: channelKeys.statuses(id) },
      ]),
    ),
  );

  const requests = new Map<string, FleetRequest>();

  for (const asked of fleetRequests(fleets)) {
    const { id } = asked.request;
    const readAt = asked.fleet.statuses?.dataUpdatedAt ?? 0;

    if (readAt > (leftAt.get(id) ?? 0)) requests.set(id, asked);
  }

  const open = Array.from(statuses).filter(([id]) => !refused.includes(id));

  // The directory and the statuses are read once the roles are known.
  const reads =
    operated.data === undefined
      ? [operated]
      : [
          operated,
          directory,
          ...open.map(([, { items, ...read }]) => ({ ...read, data: items })),
        ];

  const missing = reads.filter(({ data }) => data === undefined);

  return {
    /** As in the menu, or because every fleet's statuses are refused. */
    closed: rolesRefused || (operated.data !== undefined && open.length === 0),
    requests,
    /** The reads as one, which has data once every part has. */
    read: {
      data: missing.length === 0 ? requests : undefined,
      isFetched: missing.every((read) => read.isFetched),
      isRefetchError: reads.some(
        ({ data, error }) => data !== undefined && error !== null,
      ),
      refetch: async () => Promise.all(missing.map(({ refetch }) => refetch())),
    },
  };
}
