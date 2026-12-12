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
import {
  liveProjectKeys,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";

import { useIssueListView } from "./use-issue-list.ts";
import { useListLive } from "./use-list-live.ts";

import type { ListControls } from "./use-list-controls.ts";
import type { MyIssuesTab } from "./my-issues-tabs.ts";

/** The first tab with issues, else Assigned to me; Assigned to me if counting failed. */
function firstTabWithIssues(
  counts: readonly {
    readonly isError: boolean;
    readonly data?: number | undefined;
  }[],
): MyIssuesTab {
  if (counts.some((count) => count.isError)) return "assigned";

  const index = counts.findIndex((count) => (count.data ?? 0) > 0);

  return myIssuesTabs[index]?.id ?? "assigned";
}

/** Everything My issues shows, for the tab in the URL (or the default). */
export function useMyIssues(
  urlTab: MyIssuesTab | undefined,
  controls: ListControls,
) {
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const { subIssues } = controls;
  const [filters, setFilters] = useState(noFilters);
  const [firstTab, setFirstTab] = useState<MyIssuesTab | null>(null);

  const tabQueries = useMemo(
    () =>
      myIssuesTabs.map((tab) =>
        myIssuesQuery(
          tab.id,
          applicableFilters(filters, myIssuesFilterFields(tab.id)),
        ),
      ),
    [filters],
  );

  const counts = useIssueCounts(tabQueries);

  // Chosen once, from the first counts, so a live refresh never switches tab.
  if (
    urlTab === undefined &&
    firstTab === null &&
    counts.every((count) => !count.isPending)
  )
    setFirstTab(firstTabWithIssues(counts));

  const tab = urlTab ?? firstTab;
  const fields = myIssuesFilterFields(tab);
  const applied = applicableFilters(filters, fields);

  const list = useIssueListView(
    tab === null ? null : myIssuesQuery(tab, applied),
    { showSubIssues: subIssues, groupBy: "stateType", trackerProject: null },
  );

  const projects = directory.data ?? [];
  const editable = editableProjects(identity, projects);
  const canEdit = editable.length > 0 || canEditAnywhere(identity);

  // Readable projects that are not archived.
  const current = [...liveProjectKeys(projects)];

  const refresh = useListLive(current, () => {
    controls.handleCreatingChange(false);
  });

  return {
    tab,
    fields,
    applied,
    handleFiltersChange: (patch: typeof noFilters) => {
      setFilters((previous) => ({ ...previous, ...patch }));
    },
    ownerProjects: current,
    counts: counts.map((count) =>
      count.isError ? null : (count.data ?? null),
    ),
    list,
    editable,
    canCreate: canEdit && editable.length > 0,
    readOnlyNames: canEdit ? null : viewedInitiativeNames(identity),
    handleRetry: () => {
      void directory.refetch();
      refresh();
    },
  };
}
