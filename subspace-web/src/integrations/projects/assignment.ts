import { useServices } from "@/app/services-context.ts";
import { adminKeys } from "@/integrations/admin/keys.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { identityKeys } from "@/integrations/identity/keys.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { peopleKeys } from "@/integrations/people/keys.ts";

import { settingsCallbacks } from "./settings.ts";

import type { ProjectAssignment } from "./types.ts";

/** Moving a project changes inherited access, eligible people and both initiative totals. */
export function useProjectAssignment(projectKey: string) {
  const { api, queryClient, sessionResets } = useServices();
  const settings = settingsCallbacks(queryClient, projectKey);

  async function refreshWithAccess(settingsRefresh: Promise<void>) {
    const affected = [
      identityKeys.all,
      initiativeKeys.all,
      peopleKeys.all,
      adminKeys.all,
      decisionKeys.all,
    ];

    await Promise.all([
      settingsRefresh,
      ...affected.map(async (queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    ]);
  }

  return useSessionMutation(sessionResets, {
    mutationFn: async (body: ProjectAssignment) =>
      api.unwrap(
        api.client.PUT("/api/v1/projects/{reference}/initiative", {
          params: { path: { reference: projectKey } },
          body,
        }),
      ),
    onSuccess: async (saved) => {
      await refreshWithAccess(settings.onSuccess(saved));
    },
    onError: async (error) => {
      await refreshWithAccess(settings.onError(error));
    },
  });
}
