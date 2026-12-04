import { useQueryClient } from "@tanstack/react-query";

import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";

/**
 * Keeps a project's overview current: every read about the project, and
 * its trackers (read through the issues' key). While `live`, a change in
 * the project re-reads them in place; an access change clears and re-reads
 * them. Returns the retry for a failed read.
 */
export function useProjectRefresh(projectKey: string, live: boolean) {
  const queryClient = useQueryClient();

  const queryKeys = [
    projectKeys.project(projectKey),
    issueKeys.trackers(projectKey),
  ];

  useLiveRefresh(live ? [projectKey] : [], () => {
    for (const queryKey of queryKeys)
      void queryClient.invalidateQueries({ queryKey });
  });

  useOnAccessChange(() => {
    for (const queryKey of queryKeys)
      void queryClient.resetQueries({ queryKey });
  });

  return () => {
    for (const queryKey of queryKeys)
      void queryClient.refetchQueries({ queryKey });
  };
}
