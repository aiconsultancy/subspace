import { useServices } from "@/app/services-context.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { decisionQuery } from "@/integrations/decisions/queries.ts";
import { refreshDesignHistory } from "@/integrations/issues/design-cache.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";

import { readLatest, refreshReads } from "@/integrations/live/refresh.ts";
import { designIssueId } from "./lifecycle.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/**
 * Keeps one decision's page current. The shared reads follow the decision
 * itself and its comments. A change to one of its linked issues (which may
 * rename it) reads it and its history again in place; an access change clears
 * every decision and reads again after `onAccessChange`.
 */
export function useDecisionRefresh(
  reference: string,
  decision: DecisionDetail | undefined,
  onAccessChange: () => void,
) {
  const { api, queryClient } = useServices();
  const projectKey = decision?.projectKey;

  useLiveRefresh(projectKey === undefined ? [] : [projectKey], (change) => {
    const issueId = decision && designIssueId(decision);

    if (issueId && (change === null || change.issueId === issueId)) {
      refreshDesignHistory(queryClient, issueId);
      refreshReads(queryClient, { queryKey: issueKeys.detail(issueId) });
    }

    if (!decision?.issues.items.some(({ id }) => id === change?.issueId))
      return;

    for (const queryKey of [
      decisionKeys.detail(reference),
      decisionKeys.revisions(decision.id),
    ])
      refreshReads(queryClient, { queryKey });
  });

  useOnAccessChange(() => {
    onAccessChange();
    void queryClient.resetQueries({ queryKey: decisionKeys.all });
  });

  return {
    /** Reads the decision again, keeping it on screen; the latest, or null if gone. */
    reread: async () => {
      try {
        const latest = await readLatest(
          queryClient,
          decisionQuery(api, reference),
        );

        await queryClient.invalidateQueries({
          queryKey: decisionKeys.revisions(latest.id),
        });

        return latest;
      } catch {
        return null;
      }
    },
    /** The decision is gone, or access to it: read it again from scratch. */
    reload: () => {
      void queryClient.resetQueries({
        queryKey: decisionKeys.detail(reference),
      });
    },
  };
}
