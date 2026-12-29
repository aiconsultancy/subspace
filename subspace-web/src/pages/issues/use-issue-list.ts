import { useMemo } from "react";

import { useIssueList, useTrackers } from "@/integrations/issues/queries.ts";
import { buildIssueList } from "./tree.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { ParentRef, TreeOptions } from "./tree.ts";
import type { IssueQuery, IssueSummary } from "@/integrations/issues/types.ts";

interface TrackerChildren {
  readonly query: IssueQuery;
  /** Include a parent even when only its child matched the filters. */
  readonly keepParent: boolean;
}

export interface IssueListOptions extends Omit<TreeOptions, "parents"> {
  /** Where to look for parents missing from the list; null for every project. */
  readonly trackerProject: string | null;
  /** The Trackers list reads its children separately from its top-level rows. */
  readonly trackerChildren?: TrackerChildren | undefined;
}

function missesParent(items: readonly IssueSummary[]) {
  const ids = new Set(items.map((issue) => issue.id));

  return items.some(
    (issue) => issue.parentId !== null && !ids.has(issue.parentId),
  );
}

/** Include only children whose readable tracker can be shown in this list. */
function mergeTrackerRows(
  trackers: readonly IssueSummary[],
  children: readonly IssueSummary[],
  possibleParents: readonly IssueSummary[] = [],
) {
  const ids = new Set(trackers.map(({ id }) => id));
  const childParents = new Set(children.map(({ parentId }) => parentId));

  const missingParents = possibleParents.filter(
    ({ id }) => !ids.has(id) && childParents.has(id),
  );

  for (const { id } of missingParents) ids.add(id);

  return [
    ...trackers,
    ...missingParents,
    ...children.filter(
      ({ parentId }) => parentId !== null && ids.has(parentId),
    ),
  ];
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
  const { trackerChildren } = options;
  const withChildren = trackerChildren !== undefined;
  const keepParent = trackerChildren?.keepParent === true;
  const rows = useIssueList(query);
  const children = useIssueList(trackerChildren?.query ?? null);

  const childItems =
    withChildren && !children.isPlaceholderData && !rows.isPlaceholderData
      ? children.data
      : undefined;

  // A failed query has no placeholder: its data is gone unless it loaded before.
  const failed = rows.isError && rows.data === undefined;

  const items = failed ? undefined : rows.data;

  const needsContext =
    keepParent &&
    items !== undefined &&
    childItems !== undefined &&
    missesParent([...items, ...childItems]);

  const trackers = useTrackers(
    options.trackerProject,
    (options.showSubIssues && items !== undefined && missesParent(items)) ||
      needsContext,
    query?.projectIds,
  );

  const childrenPending =
    withChildren &&
    (children.isPending ||
      children.isPlaceholderData ||
      (needsContext && trackers.isPending));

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

  const {
    showSubIssues,
    groupBy,
    states,
    isInitiallyFolded,
    trackerExpansion,
  } = options;

  const manual = query?.order === "manual" && !rows.isPlaceholderData;

  const listItems = useMemo(() => {
    if (items === undefined || (childrenPending && items.length === 0))
      return null;

    return childItems === undefined
      ? items
      : mergeTrackerRows(
          items,
          childItems,
          keepParent ? trackers.data : undefined,
        );
  }, [items, childItems, keepParent, trackers.data, childrenPending]);

  const model = useMemo(
    () =>
      listItems === null
        ? undefined
        : buildIssueList(listItems, {
            showSubIssues,
            trackerExpansion,
            keepChildrenWithParents: withChildren,
            manual,
            groupBy,
            states,
            isInitiallyFolded,
            parents,
          }),
    [
      listItems,
      showSubIssues,
      trackerExpansion,
      withChildren,
      manual,
      groupBy,
      states,
      isInitiallyFolded,
      parents,
    ],
  );

  return {
    model,
    manualProject: manual && !withChildren ? query.project : undefined,
    /** The rows as read, in the list's order (the board groups them itself). */
    items,
    /** Parents named from the trackers, for sub-issues whose parent is not listed. */
    parents,
    error: rows.error === null ? null : toApiError(rows.error),
    refreshFailed:
      (rows.isRefetchError && !failed) ||
      (withChildren && children.isError) ||
      (needsContext && trackers.isError),
    refetch: rows.refetch,
  };
}
