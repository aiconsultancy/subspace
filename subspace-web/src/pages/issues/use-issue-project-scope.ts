import { useSyncExternalStore } from "react";

import {
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";
import {
  allProjects,
  readLastProject,
  resolveProjectSelection,
  subscribeToLastProject,
} from "@/integrations/projects/selection.ts";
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
) {
  const directory = useProjectDirectory();
  const saved = useSyncExternalStore(subscribeToLastProject, readLastProject);
  const projects = directory.data?.filter(({ archived }) => !archived);
  const explicit = fromUrl?.trim();

  const all =
    explicit === allProjects ||
    (!explicit &&
      (saved === allProjects ||
        (defaultAll &&
          (saved === null || !projectByKey(projects ?? [], saved)))));

  const error = directory.error === null ? null : toApiError(directory.error);

  const selection: IssueProjectSelection =
    all && projects !== undefined
      ? { status: "all", projects }
      : resolveProjectSelection(explicit, directory.data, error, saved);

  return { selection, refetch: directory.refetch };
}
