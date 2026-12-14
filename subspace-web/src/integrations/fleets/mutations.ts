import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { isApiError } from "@/lib/api/errors.ts";
import { fleetAccessQuery } from "./queries.ts";

import type { FleetAccess, FleetAccessUpdate } from "./types.ts";

/** Writes one grant and refreshes the fleet's access after a refusal or conflict. */
export function useFleetGrantChange(fleetId: string) {
  const { api, queryClient } = useServices();
  const { queryKey } = fleetAccessQuery(api, fleetId);

  return useMutation({
    mutationFn: async ({
      subject,
      body,
    }: {
      subject: string;
      body: FleetAccessUpdate;
    }) =>
      api.unwrap(
        api.client.PUT("/api/v1/fleets/{fleetId}/access/{subject}", {
          params: { path: { fleetId, subject } },
          body,
        }),
      ),
    onSuccess: (access) => {
      queryClient.setQueryData<FleetAccess>(queryKey, (prior) =>
        prior !== undefined && prior.version > access.version ? prior : access,
      );
    },
    onError: async (error) => {
      if (
        isApiError(error, "versionConflict") ||
        isApiError(error, "forbidden")
      )
        await queryClient.invalidateQueries({ queryKey });
    },
  });
}
