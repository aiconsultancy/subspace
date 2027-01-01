import { decisionCommentKey } from "@/integrations/decisions/comments.ts";
import { useServices } from "@/app/services-context.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { decisionQuery } from "@/integrations/decisions/queries.ts";
import { refreshDesignHistory } from "@/integrations/issues/design-cache.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
  useOnDecisionChange,
  useOnDecisionComment,
} from "@/integrations/live/hooks.ts";

import { refreshReads } from "@/integrations/live/refresh.ts";
import { designIssueId } from "./lifecycle.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/**
 * Keeps one decision's page current. A reconnection, or a change to one
 * of its linked issues (which may rename it), reads it and its history
 * again in place; an access change clears every decision and reads again
 * after `onAccessChange`.
 */
export function useDecisionRefresh(
  reference: string,
  decision: DecisionDetail | undefined,
  onAccessChange: () => void,
) {
  const { api, queryClient } = useServices();
  const projectKey = decision?.projectKey;

  const refreshHistory = async (id: string | undefined) => {
    if (id !== undefined)
      await queryClient.invalidateQueries({
        queryKey: decisionKeys.revisions(id),
      });
  };

  const refreshComments = () => {
    if (decision)
      void queryClient.invalidateQueries({
        queryKey: decisionCommentKey(decision.id),
      });
  };

  const isOther = (id: string | null) =>
    id !== null && decision !== undefined && decision.id !== id;

  useOnDecisionComment((id) => {
    if (!isOther(id)) refreshComments();
  });

  useOnDecisionChange((id) => {
    if (isOther(id)) return;

    refreshComments();
    void queryClient.invalidateQueries({
      queryKey: decisionKeys.detail(reference),
    });
  });

  useLiveRefresh(projectKey === undefined ? [] : [projectKey], (change) => {
    if (change === null) refreshComments();

    const issueId = decision && designIssueId(decision);

    if (issueId && (change === null || change.issueId === issueId)) {
      refreshDesignHistory(queryClient, issueId);
      refreshReads(queryClient, { queryKey: issueKeys.detail(issueId) });
    }

    const linked =
      change === null ||
      decision?.issues.items.some((issue) => issue.id === change.issueId);

    if (linked !== true) return;

    void queryClient.invalidateQueries({
      queryKey: decisionKeys.detail(reference),
    });
    void refreshHistory(decision?.id);
  });

  useOnAccessChange(() => {
    onAccessChange();
    void queryClient.resetQueries({ queryKey: decisionKeys.all });
  });

  return {
    /** Reads the decision again, keeping it on screen; the latest, or null if gone. */
    reread: async () => {
      try {
        const latest = await queryClient.query({
          ...decisionQuery(api, reference),
          staleTime: 0,
        });

        await refreshHistory(latest.id);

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
