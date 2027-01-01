import { useQueryClient } from "@tanstack/react-query";

import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { openDecisions } from "@/integrations/decisions/queries.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";
import { changedPart } from "@/integrations/live/issue-actions.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";

/**
 * Keeps a project's overview current: every read about the project, its
 * trackers and its open decisions (read through the issues' and decisions'
 * keys). While `live`, a change in the project re-reads them in place, except
 * the decisions, which follow their own events everywhere; an access change
 * clears and re-reads them. Returns the retry for a failed read.
 */
export function useProjectRefresh(projectKey: string, live: boolean) {
  const queryClient = useQueryClient();

  const ownKeys = [
    projectKeys.project(projectKey),
    issueKeys.trackers(projectKey),
  ];

  const queryKeys = [...ownKeys, decisionKeys.list(openDecisions(projectKey))];

  useLiveRefresh(live ? [projectKey] : [], (change) => {
    // The overview shows nothing that a comment or a to-do changes.
    if (change && changedPart(change.action) !== "issue") return;

    for (const queryKey of ownKeys) refreshReads(queryClient, { queryKey });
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
