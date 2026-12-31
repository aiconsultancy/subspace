import { useServices } from "@/app/services-context.ts";
import { refreshDesignHistory } from "@/integrations/issues/design-cache.ts";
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
    if (issue)
      refreshReads(queryClient, {
        queryKey: issueKeys.designProposals(issue.id),
      });
  });

  useLiveRefresh(issue ? [issue.projectKey] : [], (change) => {
    if (!issue) return;

    const pages = queryClient.getQueryData<InfiniteData<Page<IssueRelation>>>(
      issueKeys.relationsAfter(
        issue.identifier,
        issue.relations.nextCursor ?? "",
      ),
    )?.pages;

    const relations = mergeRelationPages(issue.relations, pages);
    const reads = change ? changedReads(change, issue, relations) : "all";

    if (reads === null) return;

    if (reads === "all") refreshDesignHistory(queryClient, issue.id);

    // Evidence and activity are keyed by the issue's UUID.
    for (const reference of new Set([key, issue.id, issue.identifier])) {
      refreshReads(queryClient, {
        queryKey: issueKeys.detail(reference),
        exact: reads !== "all",
      });

      if (reads !== "all")
        for (const read of reads)
          refreshReads(queryClient, { queryKey: read(reference) });
    }
  });

  useOnAccessChange(() => {
    onAccessChange();
    void queryClient.resetQueries({ queryKey: issueKeys.all });
  });
}
