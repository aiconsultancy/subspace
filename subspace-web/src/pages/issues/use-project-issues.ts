import { useIdentity } from "@/integrations/identity/queries.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import { useWorkflow } from "@/integrations/issues/queries.ts";
import {
  allFilterFields,
  applicableFilters,
  isFiltered,
  issueViews,
  projectIssuesQuery,
  readView,
} from "./query.ts";
import { useProjectSelection } from "@/integrations/projects/selection.ts";

import { useIssueListView } from "./use-issue-list.ts";
import { useListLive } from "./use-list-live.ts";

import type { ListControls } from "./use-list-controls.ts";

/** Everything the project issues page shows, for the URL's project and view. */
export function useProjectIssues(
  search: {
    readonly project?: string | undefined;
    readonly view?: string | undefined;
    readonly hasEvidence?: boolean | undefined;
  },
  controls: ListControls,
) {
  const identity = useIdentity();
  const { selection, refetch } = useProjectSelection(search.project);
  const view = readView(search.view);

  const project =
    selection.status === "selected" ? selection.project : undefined;

  const workflow = useWorkflow(project?.key ?? null);

  const applied = applicableFilters(controls.filters, allFilterFields);

  const list = useIssueListView(
    project
      ? projectIssuesQuery(project.key, view, applied, search.hasEvidence)
      : null,
    {
      showSubIssues: controls.subIssues,
      groupBy: "state",
      states: workflow.data,
      trackerProject: project?.key ?? null,
    },
  );

  const refresh = useListLive(project ? [project.key] : [], () => {
    controls.handleCreatingChange(false);
  });

  const editable = editableProjects(
    identity,
    "projects" in selection ? selection.projects : [],
  );

  const canCreate =
    project !== undefined && editable.some((item) => item.key === project.key);

  return {
    view,
    fields: allFilterFields,
    applied,
    filtered: search.hasEvidence !== undefined || isFiltered(applied),
    ownerProjects: project ? [project.key] : [],
    emptyText: issueViews.find((item) => item.id === view)?.empty ?? "",
    project,
    selection,
    list,
    /** The project's workflow states, for the board's columns. */
    states: workflow.data,
    statesLoading: project !== undefined && workflow.isPending,
    canCreate,
    readOnly: project !== undefined && !canCreate,
    editable,
    handleRetry: () => {
      void refetch();
      refresh();
    },
  };
}

export type ProjectIssues = ReturnType<typeof useProjectIssues>;
