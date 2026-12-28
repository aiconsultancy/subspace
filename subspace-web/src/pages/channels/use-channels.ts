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

import type { FleetStatuses } from "@/integrations/channels/queries.ts";
import type { ChannelRequest } from "@/integrations/channels/types.ts";
import type { Channel, FleetChannels } from "./channels.ts";

const route = getRouteApi("/_shell/channels");

/** While Channels is open, its statuses are read this often. */
const refreshMs = 15_000;

/** Something a fleet needs from the person, and the channel that asks. */
export interface FleetRequest {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly request: ChannelRequest;
}

/** The fleets the person operates, with their channels, and their statuses read every `intervalMs`. */
export function useOperatedChannels(intervalMs: number) {
  const { api } = useServices();
  const operated = useQuery(operatedFleetsQuery(api));

  const directory = useQuery({
    ...fleetDirectoryQuery(api),
    // Most people operate no fleet, and need no names.
    enabled: (operated.data?.length ?? 0) > 0,
  });

  const statuses = useChannelStatuses(operated.data ?? [], intervalMs);

  // Undefined until both the roles and the directory are known.
  const fleets =
    operated.data &&
    directory.data
      ?.filter(({ id }) => operated.data.includes(id))
      .map((fleet) => fleetChannels(fleet));

  return { directory, operated, fleets, statuses };
}

/** What needs the person in these fleets, fleet by fleet. */
export function fleetRequests(
  fleets: readonly FleetChannels[],
  statuses: ReadonlyMap<string, FleetStatuses>,
): FleetRequest[] {
  return fleets.flatMap((fleet) => {
    const items = statuses.get(fleet.id)?.items ?? [];

    return openRequests(items).map((request) => ({
      fleet,
      channel: requestChannel(fleet, items, request),
      request,
    }));
  });
}

/** The operated fleets and the list's initiative filter, for every Channels page. */
export function useChannels() {
  const { initiatives } = useIdentity();
  const { initiative: selected } = route.useSearch();

  const { directory, operated, fleets, statuses } =
    useOperatedChannels(refreshMs);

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
    /** The fleets the initiative filter leaves in the list. */
    listed,
    /** What needs the person in the listed fleets, fleet by fleet. */
    requests: fleetRequests(listed ?? [], statuses),
    filters,
    filter,
    statuses,
  };
}
