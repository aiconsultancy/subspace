import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  canEditProject,
  editableProjects,
} from "@/integrations/issues/access.ts";
import { useWorkflow } from "@/integrations/issues/queries.ts";
import {
  issueViews,
  projectIssuesQuery,
  readView,
} from "@/integrations/issues/query.ts";
import { useProjectDirectory } from "@/integrations/projects/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { chooseProject } from "./project-choice.ts";
import { useIssueListView } from "./use-issue-list.ts";
import { useListLive } from "./use-list-live.ts";

import type { ListControls } from "./use-list-controls.ts";

/** Everything the project issues page shows, for the URL's project and view. */
export function useProjectIssues(
  search: {
    readonly project?: string | undefined;
    readonly view?: string | undefined;
  },
  controls: ListControls,
) {
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const projects = directory.data ?? [];
  const view = readView(search.view);

  const { key, project } = directory.data
    ? chooseProject(search.project, projects)
    : { key: null, project: undefined };

  const workflow = useWorkflow(project?.key ?? null);

  const list = useIssueListView(
    project ? projectIssuesQuery(project.key, view, controls.filters) : null,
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

  const canCreate = canEditProject(identity, project);

  return {
    view,
    emptyText: issueViews.find((item) => item.id === view)?.empty ?? "",
    project,
    projects: projects.filter((item) => !item.archived),
    /** The directory loaded and lists no project at all. */
    noProjects: directory.data !== undefined && key === null,
    /** The URL names a project the directory doesn't list (or lists as archived). */
    missing: directory.data !== undefined && key !== null && !project,
    directoryError:
      directory.data === undefined && directory.error !== null
        ? toApiError(directory.error)
        : null,
    loadingDirectory: directory.data === undefined,
    list,
    canCreate,
    readOnly: project !== undefined && !canCreate,
    editable: editableProjects(identity, projects),
    handleRetry: () => {
      void directory.refetch();
      refresh();
    },
  };
}
