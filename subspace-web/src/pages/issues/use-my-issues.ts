import { useMemo, useState } from "react";

import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  canEditAnywhere,
  editableProjects,
  viewedInitiativeNames,
} from "@/integrations/issues/access.ts";
import { useIssueCounts } from "@/integrations/issues/queries.ts";
import { myIssuesTabs } from "./my-issues-tabs.ts";
import {
  applicableFilters,
  myIssuesFilterFields,
  myIssuesQuery,
  noFilters,
} from "./query.ts";
import { useIssueProjectScope } from "./use-issue-project-scope.ts";

import { useIssueListView } from "./use-issue-list.ts";
import { useListLive } from "./use-list-live.ts";

import type { ListControls } from "./use-list-controls.ts";
import type { TabChoice } from "./my-issues-tabs.ts";

/** The first tab with issues, else Assigned to me; Assigned to me if counting failed. */
function firstTabWithIssues(
  counts: readonly {
    readonly isError: boolean;
    readonly data?: number | undefined;
  }[],
): TabChoice["id"] {
  if (counts.some((count) => count.isError)) return "assigned";

  const index = counts.findIndex((count) => (count.data ?? 0) > 0);

  return myIssuesTabs[index]?.id ?? "assigned";
}

/** Everything My issues shows, for the tab in the URL (or the default). */
export function useMyIssues(
  urlTab: TabChoice["id"] | undefined,
  projectReference: string | undefined,
  controls: ListControls,
) {
  const identity = useIdentity();

  const { selection, refetch, projectIds, linkedInitiativeId } =
    useIssueProjectScope(projectReference, true);

  const project = selection.status === "selected" ? selection.project : null;
  const key = project?.key;
  const scopeKey = key ?? projectIds?.join(",");
  const ready = selection.status === "all" || project !== null;
  const { subIssues } = controls;
  const [filters, setFilters] = useState(noFilters);

  const [firstTab, setFirstTab] = useState<{
    readonly project: string | undefined;
    readonly tab: TabChoice["id"];
  } | null>(null);

  const defaultTab = firstTab?.project === scopeKey ? firstTab?.tab : undefined;

  const tabQueries = useMemo(
    () =>
      myIssuesTabs.map((tab) =>
        myIssuesQuery(
          tab.id,
          applicableFilters(filters, myIssuesFilterFields(tab.id)),
          key,
          projectIds,
        ),
      ),
    [filters, key, projectIds],
  );

  const counts = useIssueCounts(tabQueries, ready);

  // Choose from the first counts for this scope. Live refresh keeps the tab.
  if (
    urlTab === undefined &&
    ready &&
    defaultTab === undefined &&
    counts.every((count) => !count.isPending)
  )
    setFirstTab({ project: scopeKey, tab: firstTabWithIssues(counts) });

  const tab = urlTab ?? defaultTab ?? null;
  const fields = myIssuesFilterFields(tab);
  const applied = applicableFilters(filters, fields);

  const list = useIssueListView(
    !ready || tab === null
      ? null
      : myIssuesQuery(tab, applied, key, projectIds),
    { showSubIssues: subIssues, groupBy: "stateType", trackerProject: null },
  );

  const projects = "projects" in selection ? selection.projects : [];
  const editable = editableProjects(identity, projects);

  const canEdit =
    editable.length > 0 || (key === undefined && canEditAnywhere(identity));

  // Readable projects that are not archived.
  const current = key ? [key] : projects.map((item) => item.key);

  const refresh = useListLive(current, () => {
    controls.handleCreatingChange(false);
  });

  return {
    tab,
    selection,
    linkedInitiativeId,
    project,
    fields,
    applied,
    handleFiltersChange: (patch: typeof noFilters) => {
      setFilters((previous) => ({ ...previous, ...patch }));
    },
    peopleProjects: current,
    counts: ready
      ? counts.map((count) => (count.isError ? null : (count.data ?? null)))
      : [],
    list,
    editable,
    canCreate: canEdit && editable.length > 0,
    readOnlyNames: canEdit ? null : viewedInitiativeNames(identity),
    handleRetry: () => {
      void refetch();
      refresh();
    },
  };
}

export type MyIssues = ReturnType<typeof useMyIssues>;
