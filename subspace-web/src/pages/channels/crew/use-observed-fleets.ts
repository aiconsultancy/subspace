import { useQueries, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { crewFleetQuery } from "@/integrations/fleets/crew-queries.ts";
import {
  fleetDirectoryQuery,
  fleetRolesQuery,
} from "@/integrations/fleets/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import { fleetChannels } from "@/pages/channels/channels.ts";

const refreshMs = 60_000;

/** Observer access is kept separate from the operated fleet set used by IRC. */
export function useObservedFleets(userId: string, enabled = true) {
  const { api } = useServices();

  const roles = useQuery({
    ...fleetRolesQuery(api),
    enabled,
    refetchInterval: refreshMs,
  });

  const items = unlessGone(roles.data, roles.error) ?? [];

  const observerIds = new Set(
    items.flatMap(({ id, role }) => (role === "observer" ? [id] : [])),
  );

  const directory = useQuery({
    ...fleetDirectoryQuery(api),
    enabled: enabled && observerIds.size > 0,
  });

  const observed = (unlessGone(directory.data, directory.error) ?? []).flatMap(
    (fleet) => {
      if (!observerIds.has(fleet.id)) return [];

      const ships = fleetChannels(fleet, false).ships.flatMap((ship) =>
        ship.captainIds === undefined
          ? []
          : [
              {
                fleetId: fleet.id,
                shipId: ship.id,
                userId,
                captainIds: ship.captainIds,
              },
            ],
      );

      return ships.length === 0 ? [] : [{ fleet, ships }];
    },
  );

  const probes = useQueries({
    queries: observed.map(({ ships }) => ({
      ...crewFleetQuery(api, ships),
      enabled,
    })),
  });

  const fleets = observed.flatMap(({ fleet }, index) =>
    probes[index]?.data === true ? [fleet] : [],
  );

  return {
    fleets,
    pending:
      roles.isPending ||
      (observerIds.size > 0 && directory.isPending) ||
      probes.some((probe) => probe.isPending),
    hasEntry:
      items.some(({ role }) => role !== "observer") || fleets.length > 0,
  };
}
