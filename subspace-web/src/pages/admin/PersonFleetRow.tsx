import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { fleetAccessQuery } from "@/integrations/fleets/queries.ts";

import { PersonFleetGrant } from "./PersonFleetGrant.tsx";
import { PersonFleetRead } from "./PersonFleetRead.tsx";
import { fleetAccessLost } from "./fleet-access.ts";

import type { PersonFleetProps } from "./PersonFleetGrant.tsx";

/** The person's role on one fleet that the reader manages. */
export function PersonFleetRow({
  fleet,
  person,
  self,
  panel,
}: PersonFleetProps) {
  const { api } = useServices();
  const read = useQuery(fleetAccessQuery(api, fleet.id));
  const { data: access, error, isError } = read;

  if (fleetAccessLost(error) || access?.canManage === false) return null;

  return (
    <li className="py-3 first:pt-0">
      <fieldset
        aria-label={fleet.name}
        className="flex min-w-0 flex-col gap-2 *:max-w-none"
      >
        {access === undefined ? (
          <span className="font-semibold">{fleet.name}</span>
        ) : (
          <PersonFleetGrant
            fleet={fleet}
            person={person}
            self={self}
            panel={panel}
            access={access}
            stale={isError}
            onReread={() => {
              void read.refetch();
            }}
          />
        )}
        <PersonFleetRead read={read} what="fleet" />
      </fieldset>
    </li>
  );
}
