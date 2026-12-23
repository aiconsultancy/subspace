import { useServices } from "@/app/services-context.ts";
import { invalidateDesignHistory } from "@/integrations/issues/design-cache.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
  useOnDecisionChange,
} from "@/integrations/live/hooks.ts";

import type {
  IssueDetail,
  IssueRelation,
} from "@/integrations/issues/types.ts";
import type { CollectedPages, Page } from "@/lib/api/pages.ts";
import type { IssueChange } from "@/lib/live/live-updates.ts";

/** The keys whose changes show on the issue's page. */
function relatedKeys(
  key: string,
  issue: IssueDetail | undefined,
  relations: readonly IssueRelation[],
) {
  return new Set([
    key,
    ...(issue && issue.identifier !== key ? [issue.identifier] : []),
    ...(issue?.parent ? [issue.parent.identifier] : []),
    ...(issue?.children?.items.map((child) => child.identifier) ?? []),
    ...relations.map((relation) => relation.identifier),
  ]);
}

function concerns(
  change: IssueChange,
  keys: ReadonlySet<string>,
  issueId: string | undefined,
) {
  return (
    (issueId !== undefined && change.issueId === issueId) ||
    keys.has(change.identifier) ||
    (change.parentIdentifier !== null && keys.has(change.parentIdentifier))
  );
}

/**
 * Keeps the issue page current: a change to the issue, its parent, a
 * sub-issue, a relation or a child of one reads the issue and its
 * conversation again, keeping the page on screen. An access change closes
 * what is open and forgets everything read about issues.
 */
export function useIssueLive(
  key: string,
  issue: IssueDetail | undefined,
  onAccessChange: () => void,
) {
  const { queryClient } = useServices();

  useOnDecisionChange(() => {
    if (!issue) return;
    const queryKey = issueKeys.designProposals(issue.id);

    // Invalidation alone joins a pending first read, which may predate the change.
    if (queryClient.getQueryState(queryKey)?.status === "pending")
      void queryClient.resetQueries({ queryKey });
    else void queryClient.invalidateQueries({ queryKey });
  });

  useLiveRefresh(issue ? [issue.projectKey] : [], (change) => {
    const cursor = issue?.relations.nextCursor ?? null;

    const relations = [
      ...(issue?.relations.items ?? []),
      ...((cursor === null
        ? undefined
        : queryClient.getQueryData<CollectedPages<Page<IssueRelation>>>(
            issueKeys.relationsAfter(issue?.identifier ?? key, cursor),
          )?.items) ?? []),
    ];

    if (
      change !== null &&
      !concerns(change, relatedKeys(key, issue, relations), issue?.id)
    )
      return;

    if (issue && (change === null || change.issueId === issue.id))
      invalidateDesignHistory(queryClient, issue.id);

    void queryClient.invalidateQueries({ queryKey: issueKeys.detail(key) });

    // Evidence and activity are keyed by the issue's UUID.
    if (issue && issue.id !== key)
      void queryClient.invalidateQueries({
        queryKey: issueKeys.detail(issue.id),
      });

    if (issue && issue.identifier !== key)
      void queryClient.invalidateQueries({
        queryKey: issueKeys.detail(issue.identifier),
      });
  });

  useOnAccessChange(() => {
    onAccessChange();
    void queryClient.resetQueries({ queryKey: issueKeys.all });
  });
}
