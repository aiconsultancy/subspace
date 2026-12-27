import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { useChannelStatuses } from "@/integrations/channels/queries.ts";
import { fleetDirectoryQuery } from "@/integrations/fleets/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { fleetChannels } from "./channels.ts";

const route = getRouteApi("/_shell/channels");

/** While Channels is open, its statuses are read this often. */
const refreshMs = 15_000;

/** The person's fleets with their channels and statuses, for every Channels page. */
export function useChannels() {
  const { api } = useServices();
  const { initiatives } = useIdentity();
  const { initiative: selected } = route.useSearch();
  const directory = useQuery(fleetDirectoryQuery(api));
  const fleets = directory.data?.map((fleet) => fleetChannels(fleet));

  const statuses = useChannelStatuses(
    fleets?.map((fleet) => fleet.id) ?? [],
    refreshMs,
  );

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

  return {
    directory,
    fleets,
    /** The fleets the initiative filter leaves in the list. */
    listed:
      filter === undefined
        ? fleets
        : fleets?.filter((fleet) =>
            filter.effectiveFleetIds?.includes(fleet.id),
          ),
    filters,
    filter,
    statuses,
  };
}
