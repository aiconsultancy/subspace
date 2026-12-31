import { useServices } from "@/app/services-context.ts";
import {
  invalidateDesignHistory,
  invalidateDesignProposals,
} from "@/integrations/issues/design-cache.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
  useOnDecisionChange,
} from "@/integrations/live/hooks.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";

import { changedReads } from "./changed-reads.ts";
import { mergeRelationPages } from "./relations.ts";

import type {
  IssueDetail,
  IssueRelation,
} from "@/integrations/issues/types.ts";
import type { InfiniteData } from "@tanstack/react-query";
import type { Page } from "@/lib/api/pages.ts";

/**
 * Keeps the issue page current, keeping it on screen: a change to the issue
 * reads again what it is about, and one to its parent, a sub-issue, a
 * relation or a child of one reads the issue and those rows. An access
 * change closes what is open and forgets everything read about issues.
 */
export function useIssueLive(
  key: string,
  issue: IssueDetail | undefined,
  onAccessChange: () => void,
) {
  const { queryClient } = useServices();

  useOnDecisionChange(() => {
    if (issue) invalidateDesignProposals(queryClient, issue.id);
  });

  useLiveRefresh(issue ? [issue.projectKey] : [], (change) => {
    if (!issue) {
      refreshReads(queryClient, { queryKey: issueKeys.detail(key) });

      return;
    }

    const cursor = issue.relations.nextCursor;

    const pages =
      cursor === null
        ? undefined
        : queryClient.getQueryData<InfiniteData<Page<IssueRelation>>>(
            issueKeys.relationsAfter(issue.identifier, cursor),
          )?.pages;

    const reads =
      change === null
        ? "all"
        : changedReads(
            change,
            issue,
            mergeRelationPages(issue.relations, pages),
          );

    if (reads === null) return;

    if (reads === "all")
      invalidateDesignHistory(queryClient, issue.id, "issue");

    // Evidence and activity are keyed by the issue's UUID.
    for (const reference of new Set([key, issue.id, issue.identifier])) {
      const detail = issueKeys.detail(reference);

      if (reads === "all") {
        refreshReads(queryClient, { queryKey: detail });
        continue;
      }

      refreshReads(queryClient, { queryKey: detail, exact: true });

      for (const read of reads)
        refreshReads(queryClient, { queryKey: read(reference) });
    }
  });

  useOnAccessChange(() => {
    onAccessChange();
    void queryClient.resetQueries({ queryKey: issueKeys.all });
  });
}
