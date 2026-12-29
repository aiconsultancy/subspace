import { useSyncExternalStore } from "react";

import { projectByKey } from "@/integrations/projects/directory.ts";
import {
  allProjects,
  readLastProject,
  resolveProjectSelection,
  subscribeToLastProject,
} from "@/integrations/projects/selection.ts";
import { useWorkDirectory } from "@/integrations/projects/work-directory.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { ProjectSelection } from "@/integrations/projects/selection.ts";
import type { Project } from "@/integrations/projects/types.ts";

export type IssueProjectSelection =
  | ProjectSelection
  | { readonly status: "all"; readonly projects: readonly Project[] };

/** Issues defaults to one project and My issues to all. A URL choice wins over browser storage. */
export function useIssueProjectScope(
  fromUrl: string | undefined,
  defaultAll: boolean,
  inProject = false,
) {
  const explicit = fromUrl?.trim();

  const directory = useWorkDirectory(
    inProject,
    explicit === allProjects ? undefined : explicit,
  );

  const saved = useSyncExternalStore(subscribeToLastProject, readLastProject);
  const projects = directory.data?.filter(({ archived }) => !archived);

  const error = directory.error === null ? null : toApiError(directory.error);

  const all = directory.scoped
    ? (!explicit || explicit === allProjects) && Boolean(projects?.length)
    : explicit === allProjects ||
      (!explicit &&
        (saved === allProjects ||
          (defaultAll &&
            (saved === null ||
              error !== null ||
              (projects !== undefined && !projectByKey(projects, saved))))));

  const selection: IssueProjectSelection = all
    ? { status: "all", projects: projects ?? [] }
    : resolveProjectSelection(
        explicit === allProjects ? undefined : explicit,
        directory.data,
        error,
        saved,
      );

  return {
    selection,
    linkedInitiativeId:
      selection.status === "selected"
        ? directory.outsideProject?.initiativeId
        : undefined,
    refetch: directory.refetch,
    projectIds:
      directory.scoped && all
        ? projects?.map(({ id }) => id).toSorted()
        : undefined,
  };
}
