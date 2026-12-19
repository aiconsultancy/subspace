import { useDeferredValue, useMemo } from "react";

import { useIssueList, useTrackers } from "@/integrations/issues/queries.ts";
import { buildIssueList } from "./tree.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { ParentRef, TreeOptions } from "./tree.ts";
import type { IssueQuery, IssueSummary } from "@/integrations/issues/types.ts";

export interface IssueListOptions extends Omit<TreeOptions, "parents"> {
  /** Where to look for parents missing from the list; null for every project. */
  readonly trackerProject: string | null;
}

function missesParent(items: readonly IssueSummary[]) {
  const ids = new Set(items.map((issue) => issue.id));

  return items.some(
    (issue) => issue.parentId !== null && !ids.has(issue.parentId),
  );
}

/**
 * An issue list's rows, grouped and nested. Parents missing from the list
 * are named from the trackers, read only when needed. A refresh keeps the
 * rows; a failed first load (or a failed new query) leaves no model.
 */
export function useIssueListView(
  query: IssueQuery | null,
  options: IssueListOptions,
) {
  const rows = useIssueList(query);

  // A failed query has no placeholder: its data is gone unless it loaded before.
  const failed = rows.isError && rows.data === undefined;

  const items = failed ? undefined : rows.data;
  const deferredItems = useDeferredValue(items);
  const modelItems = items === undefined ? undefined : deferredItems;

  const trackers = useTrackers(
    options.trackerProject,
    options.showSubIssues && items !== undefined && missesParent(items),
  );

  const parents = useMemo(
    () =>
      new Map<string, ParentRef>(
        (trackers.data ?? []).map((tracker) => [
          tracker.id,
          {
            id: tracker.id,
            identifier: tracker.identifier,
            title: tracker.title,
          },
        ]),
      ),
    [trackers.data],
  );

  const { showSubIssues, groupBy, states, isInitiallyFolded } = options;

  const model = useMemo(
    () =>
      modelItems === undefined
        ? undefined
        : buildIssueList(modelItems, {
            showSubIssues,
            groupBy,
            states,
            isInitiallyFolded,
            parents,
          }),
    [modelItems, showSubIssues, groupBy, states, isInitiallyFolded, parents],
  );

  return {
    model,
    /** The rows as read, in the list's order (the board groups them itself). */
    items,
    /** Parents named from the trackers, for sub-issues whose parent is not listed. */
    parents,
    error: rows.error === null ? null : toApiError(rows.error),
    refreshFailed: rows.isRefetchError && !failed,
    refetch: rows.refetch,
  };
}
