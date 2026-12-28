import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { writeInTurn } from "@/lib/api/write-in-turn.ts";
import { usePendingWrites } from "@/lib/hooks/use-pending-writes.ts";

import { fleetAccessQuery } from "./queries.ts";

import type { FleetAccess, FleetAccessUpdate } from "./types.ts";

interface FleetGrantChange {
  readonly subject: string;
  readonly body: FleetAccessUpdate;
}

/** Writes one grant, and reads the fleet's access again if that fails. */
export function useFleetGrantChange(fleetId: string) {
  const { api, queryClient, sessionResets } = useServices();
  const { queryKey } = fleetAccessQuery(api, fleetId);

  return useMutation({
    mutationKey: queryKey,
    mutationFn: async ({ subject, body }: FleetGrantChange) =>
      writeInTurn(
        sessionResets,
        `fleets/${fleetId}`,
        body.version,
        async (version) =>
          api.unwrap(
            api.client.PUT("/api/v1/fleets/{fleetId}/access/{subject}", {
              params: { path: { fleetId, subject } },
              body: { ...body, version },
            }),
          ),
      ),
    onSuccess: (access) => {
      queryClient.setQueryData<FleetAccess>(queryKey, (prior) =>
        prior !== undefined && prior.version > access.version ? prior : access,
      );
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey });
    },
  });
}

/** Whether a grant is being saved, whichever page sent it. */
export function useFleetGrantSaving(fleetId: string, subject: string) {
  const { queryKey } = fleetAccessQuery(useServices().api, fleetId);

  return usePendingWrites<FleetGrantChange>(queryKey).some(
    (change) => change?.subject === subject,
  );
}
