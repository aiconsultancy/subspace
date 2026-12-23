import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";

import { settingsCallbacks } from "./settings.ts";

import type { CycleUpdate } from "./types.ts";

export function useChangeCycles(projectKey: string) {
  const { api, queryClient, sessionResets } = useServices();
  const { onSuccess, onError } = settingsCallbacks(queryClient, projectKey);

  return useSessionMutation(sessionResets, {
    mutationFn: async (body: CycleUpdate) =>
      api.unwrap(
        api.client.PUT("/api/v1/projects/{reference}/cycle-settings", {
          params: { path: { reference: projectKey } },
          body,
        }),
      ),
    onSuccess: async ({ project }) => onSuccess(project),
    onError,
  });
}
