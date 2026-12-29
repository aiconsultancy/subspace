import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { fleetDirectoryQuery } from "./queries.ts";

import type { Fleet } from "./types.ts";

/**
 * False for a fleet that nobody has set up, such as the "Local fleet" that
 * the first development sign-in makes. One that is registered and waits for
 * its officers has its channels already.
 */
const isSetUp = (fleet: Fleet) =>
  fleet.agents.length > 0 ||
  fleet.ships.length > 0 ||
  [
    fleet.starbaseChannel,
    fleet.commandChannel,
    fleet.ircWebsocketUrl,
    fleet.fleetApiUrl,
    fleet.agentsViewUrl,
    fleet.vmHost,
  ].some((value) => value !== null);

/** The fleets to show: those set up, and any other that is `inUse`, by ID. */
export const shownFleets = (
  fleets: readonly Fleet[],
  inUse: readonly string[] = [],
) => fleets.filter((fleet) => isSetUp(fleet) || inUse.includes(fleet.id));

/** The directory, without the fleets that nobody has set up or uses. */
export function useShownFleets(inUse: readonly string[] = [], enabled = true) {
  const { api } = useServices();

  return useQuery({
    ...fleetDirectoryQuery(api),
    enabled,
    select: (fleets) => shownFleets(fleets, inUse),
  });
}
