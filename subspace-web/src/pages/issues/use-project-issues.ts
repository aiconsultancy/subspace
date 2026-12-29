import { useIdentity } from "@/integrations/identity/queries.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import { useWorkflow } from "@/integrations/issues/queries.ts";

import { projectIssueReturnSearch } from "./issue-search.ts";
import {
  allFilterFields,
  isFiltered,
  issueViews,
  projectIssuesQuery,
  readView,
} from "./query.ts";
import { useIssueProjectScope } from "./use-issue-project-scope.ts";

import { useIssueListView } from "./use-issue-list.ts";
import { issueReturnCrumb, useRecordIssueReturn } from "./use-issue-return.ts";
import { useListLive } from "./use-list-live.ts";

import type { IssuesSearch } from "./issue-search.ts";
import type { ListControls } from "./use-list-controls.ts";

/** Everything the project issues page shows, for the URL's project and view. */
export function useProjectIssues(
  {
    project: projectKey,
    view: requestedView,
    layout = "list",
    ...applied
  }: IssuesSearch,
  controls: ListControls,
  trackersOnly: boolean,
  inProject: boolean,
) {
  const identity = useIdentity();

  const { selection, refetch, projectIds, linkedInitiativeId } =
    useIssueProjectScope(projectKey, false, inProject);

  const view = readView(requestedView);
  const { empty, isInitiallyFolded } = issueViews[view];

  const project =
    selection.status === "selected" ? selection.project : undefined;

  const all = selection.status === "all";
  const projects = "projects" in selection ? selection.projects : [];

  const selectedKeys = project ? [project.key] : [];
  const keys = all ? projects.map(({ key }) => key) : selectedKeys;

  const workflow = useWorkflow(project?.key ?? null);

  const query =
    project || all
      ? projectIssuesQuery(project?.key, view, applied, projectIds)
      : null;

  const returnSearch = {
    project: all ? "all" : project?.key,
    view: requestedView,
    layout,
    ...applied,
  };

  useRecordIssueReturn(
    query ? issueReturnCrumb(returnSearch, trackersOnly, inProject) : undefined,
    trackersOnly ? undefined : project?.key,
  );

  const filtered = isFiltered(applied);

  // Issue search can filter by one parent, but cannot ask for children
  // across a set of trackers. Read one paged project search and discard
  // its standalone issues, so filters can also find children whose parent
  // did not match without a request for each tracker.
  const trackerChildren =
    trackersOnly && query && (all || layout === "list")
      ? { query: { ...query, type: "issue" as const }, keepParent: filtered }
      : undefined;

  const list = useIssueListView(
    trackersOnly && query ? { ...query, type: "tracker" } : query,
    {
      showSubIssues: controls.subIssues,
      trackerExpansion: controls.trackerExpansion,
      trackerChildren,
      groupBy: all ? "stateType" : "state",
      isInitiallyFolded,
      states: workflow.data,
      trackerProject: project?.key ?? null,
    },
  );

  const refresh = useListLive(keys, () => {
    controls.handleCreatingChange(false);
  });

  const editable = editableProjects(identity, projects);

  const issueEmptyText = view === "all" && all ? "No issues yet." : empty;

  const canCreate = all
    ? editable.length > 0
    : editable.some((item) => item.key === project?.key);

  return {
    view,
    fields: allFilterFields,
    applied,
    filtered,
    trackersOnly,
    peopleProjects: keys,
    emptyText: trackersOnly ? "No trackers in this view." : issueEmptyText,
    all,
    project,
    returnSearch:
      inProject && project
        ? projectIssueReturnSearch(project.key, returnSearch)
        : {},
    selection,
    linkedInitiativeId,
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
