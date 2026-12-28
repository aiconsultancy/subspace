import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { writeInTurn } from "@/lib/api/write-in-turn.ts";
import { fleetAccessQuery } from "./queries.ts";

import type { FleetAccess, FleetAccessUpdate } from "./types.ts";

/** Writes one grant, and reads the fleet's access again if that fails. */
export function useFleetGrantChange(fleetId: string) {
  const { api, queryClient, sessionResets } = useServices();
  const { queryKey } = fleetAccessQuery(api, fleetId);

  return useMutation({
    mutationFn: async ({
      subject,
      body,
    }: {
      subject: string;
      body: FleetAccessUpdate;
    }) =>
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
