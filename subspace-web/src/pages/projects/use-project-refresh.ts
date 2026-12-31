import { useQueryClient } from "@tanstack/react-query";

import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { openDecisions } from "@/integrations/decisions/queries.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
  useOnDecisionChange,
} from "@/integrations/live/hooks.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";

/**
 * Keeps a project's overview current: every read about the project, its
 * trackers and its open decisions (read through the issues' and decisions'
 * keys). While `live`, a change in the project re-reads them in place, and
 * a changed decision re-reads the decisions; an access change clears and
 * re-reads them. Returns the retry for a failed read.
 */
export function useProjectRefresh(projectKey: string, live: boolean) {
  const queryClient = useQueryClient();
  const decisions = decisionKeys.list(openDecisions(projectKey));

  const queryKeys = [
    projectKeys.project(projectKey),
    issueKeys.trackers(projectKey),
    decisions,
  ];

  useLiveRefresh(live ? [projectKey] : [], () => {
    for (const queryKey of queryKeys) refreshReads(queryClient, { queryKey });
  });

  useOnDecisionChange(() => {
    refreshReads(queryClient, { queryKey: decisions });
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
