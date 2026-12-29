import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { useChannelStatuses } from "@/integrations/channels/queries.ts";
import {
  fleetDirectoryQuery,
  operatedFleetsQuery,
} from "@/integrations/fleets/queries.ts";
import { useFleetScope } from "./use-fleet-scope.ts";

import { operatedChannels, requestChannel } from "./channels.ts";
import { openRequests } from "./requests.ts";

import type { ChannelRequest } from "@/integrations/channels/types.ts";
import type { Channel, FleetChannels } from "./channels.ts";

/** A request, with the channel that shows it. */
export interface FleetRequest {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly request: ChannelRequest;
}

/** What needs the person in these fleets, fleet by fleet. */
export const fleetRequests = (fleets: readonly FleetChannels[]) =>
  fleets.flatMap((fleet) =>
    openRequests(fleet.statuses?.items ?? []).map((request): FleetRequest => ({
      fleet,
      channel: requestChannel(fleet, request),
      request,
    })),
  );

/** While Channels is open, its statuses are read this often. */
const refreshMs = 15_000;

/** The fleets the person operates, with their channels and statuses, for every Channels page. */
export function useChannels() {
  const { api } = useServices();
  const filter = useFleetScope();
  const { fleet: open } = useParams({ strict: false });
  const directory = useQuery(fleetDirectoryQuery(api));
  const operated = useQuery(operatedFleetsQuery(api));

  const statuses = useChannelStatuses(
    operated.data
      ?.filter((item) => filter.includes(item) || item.id === open)
      .map(({ id }) => id) ?? [],
    refreshMs,
  );

  // Undefined until both the roles and the directory are known.
  const fleets =
    operated.data &&
    directory.data &&
    operatedChannels(directory.data, operated.data, statuses);

  const listed = fleets?.filter((item) => filter.includes(item));

  // A direct channel link can keep one more chat open without including it in Comms.
  const connected = fleets?.filter(
    (item) => filter.includes(item) || item.id === open,
  );

  const needsScope =
    open === undefined && (filter.pending || filter.error !== null);

  return {
    /** Known to operate no fleet, so Channels is closed to the person. */
    closed: operated.data?.length === 0,
    failure: operated.error ?? directory.error ?? filter.error,
    retry: async () =>
      Promise.all([
        operated.refetch(),
        directory.refetch(),
        filter.scope.retry(),
      ]),
    fleets,
    connected: needsScope ? undefined : connected,
    /** When the person's roles were last read, which an access change repeats. */
    readAt: operated.dataUpdatedAt,
    /** The fleets the initiative filter leaves in the list. */
    listed,
    /** What needs the person in the listed fleets, fleet by fleet. */
    requests: fleetRequests(listed ?? []),
    filter,
  };
}
