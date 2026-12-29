import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";

import { initiativeKeys } from "./keys.ts";
import {
  removeInitiativeRepository,
  setInitiativeFleets,
  setInitiativeRepository,
} from "./repositories.ts";
import { refreshInitiativeSettings } from "./settings.ts";

import type { InitiativeDetail } from "./types.ts";

type FleetSettingsChange = { version: number } & (
  | { fleetIds: string[] }
  | { repository: string; enable: boolean; input?: string }
  | { repository: string; remove: true }
);

export function useInitiativeFleetChange(
  id: string,
  onSaved: (change: FleetSettingsChange) => void,
) {
  const { api, sessionResets, queryClient: client } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (change: FleetSettingsChange) => {
      if ("fleetIds" in change)
        return setInitiativeFleets(api, id, change.version, change.fleetIds);

      if ("remove" in change)
        return removeInitiativeRepository(
          api,
          id,
          change.version,
          change.repository,
        );

      return setInitiativeRepository(api, id, {
        version: change.version,
        repository: change.repository,
        fleetCheckoutEnabled: change.enable,
      });
    },
    onSuccess: async (result, change) => {
      if ("name" in result) {
        client.setQueryData<InitiativeDetail>(
          initiativeKeys.detail(id),
          (current) =>
            current && current.version <= result.version ? result : current,
        );
      }

      onSaved(change);
      await refreshInitiativeSettings(client, id, "repository" in change);
    },
    onError: async () => {
      await client.invalidateQueries({ queryKey: initiativeKeys.all });
    },
  });
}
