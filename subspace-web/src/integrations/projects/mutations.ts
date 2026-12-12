/** Project writes. None retries; each refreshes what it changed. */
import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";

import { deleteProjectAttachment } from "./api.ts";
import { projectKeys } from "./keys.ts";

/** Deletes a project's file for good; its files are read again. */
export function useDeleteProjectAttachment(projectKey: string) {
  const { api, queryClient, sessionResets } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (id: string) =>
      deleteProjectAttachment(api, projectKey, id),
    onSuccess: async () =>
      queryClient.invalidateQueries({
        queryKey: projectKeys.attachments(projectKey),
      }),
  });
}
