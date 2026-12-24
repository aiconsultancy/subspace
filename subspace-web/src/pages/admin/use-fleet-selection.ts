import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { useServices } from "@/app/services-context.ts";
import { fleetDirectoryQuery } from "@/integrations/fleets/queries.ts";

/** Pin the initial choice once and only read fleets still in the directory. */
export function useFleetSelection(
  from: "/admin/fleet-access" | "/admin/fleet-activity",
  selected: string | undefined,
) {
  const { api } = useServices();
  const fleets = useQuery(fleetDirectoryQuery(api));
  const navigate = useNavigate({ from });

  const fleetId =
    (selected === undefined
      ? fleets.data?.[0]
      : fleets.data?.find(({ id }) => id === selected)
    )?.id ?? "";

  useEffect(() => {
    if (selected === undefined && fleetId) {
      void navigate({
        search: (previous) => ({ ...previous, fleet: fleetId }),
        replace: true,
      });
    }
  }, [selected, fleetId, navigate]);

  function handleSelectFleet(fleet: string) {
    void navigate({ search: (previous) => ({ ...previous, fleet }) });
  }

  return { fleets, fleetId, handleSelectFleet };
}
