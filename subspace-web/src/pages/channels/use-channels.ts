import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { useChannelStatuses } from "@/integrations/channels/queries.ts";
import {
  fleetDirectoryQuery,
  operatedFleetsQuery,
} from "@/integrations/fleets/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { fleetChannels, requestChannel } from "./channels.ts";
import { openRequests } from "./requests.ts";

import type { ChannelRequest } from "@/integrations/channels/types.ts";
import type { Channel, FleetChannels } from "./channels.ts";

/** A request, with the channel that shows it. */
export interface FleetRequest {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly request: ChannelRequest;
}

const route = getRouteApi("/_shell/channels");

/** While Channels is open, its statuses are read this often. */
const refreshMs = 15_000;

/** The fleets the person operates, with their channels and statuses, for every Channels page. */
export function useChannels() {
  const { api } = useServices();
  const { initiatives } = useIdentity();
  const { initiative: selected } = route.useSearch();
  const directory = useQuery(fleetDirectoryQuery(api));
  const operated = useQuery(operatedFleetsQuery(api));

  const statuses = useChannelStatuses(
    operated.data?.map(({ id }) => id) ?? [],
    refreshMs,
  );

  // Undefined until both the roles and the directory are known.
  const fleets =
    operated.data &&
    directory.data?.flatMap((fleet) => {
      const own = operated.data.find(({ id }) => id === fleet.id);

      return own === undefined ? [] : [fleetChannels(fleet, own.canMessage)];
    });

  // An initiative names fleets, not ships, so it can narrow the list only by fleet.
  const filters =
    fleets === undefined || fleets.length < 2
      ? []
      : initiatives.filter((initiative) =>
          fleets.some((fleet) =>
            initiative.effectiveFleetIds?.includes(fleet.id),
          ),
        );

  const filter = filters.find((initiative) => initiative.id === selected);

  const listed =
    filter === undefined
      ? fleets
      : fleets?.filter((fleet) => filter.effectiveFleetIds?.includes(fleet.id));

  return {
    /** Known to operate no fleet, so Channels is closed to the person. */
    closed: operated.data?.length === 0,
    failure: operated.error ?? directory.error,
    retry: async () => Promise.all([operated.refetch(), directory.refetch()]),
    fleets,
    /** When the person's roles were last read, which an access change repeats. */
    readAt: operated.dataUpdatedAt,
    /** The fleets the initiative filter leaves in the list. */
    listed,
    /** What needs the person in the listed fleets, fleet by fleet. */
    requests: (listed ?? []).flatMap((fleet): FleetRequest[] => {
      const items = statuses.get(fleet.id)?.items ?? [];

      return openRequests(items).map((request) => ({
        fleet,
        channel: requestChannel(fleet, items, request),
        request,
      }));
    }),
    filters,
    filter,
    statuses,
  };
}
