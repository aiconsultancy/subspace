import { apiErrorFor, toApiError } from "@/lib/api/errors.ts";

import { projectByKey, useProjectDirectory } from "./directory.ts";

import type { ApiError } from "@/lib/api/errors.ts";
import type { Project } from "@/integrations/projects/types.ts";

export type LoadedProjectSelection = {
  readonly projects: readonly Project[];
} & (
  | { readonly status: "empty" }
  | { readonly status: "missing" }
  | { readonly status: "selected"; readonly project: Project }
);

export type ProjectSelection =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly error: ApiError }
  | LoadedProjectSelection;

const lastProjectKey = "subspace.issues.project";

export const missingProjectError = apiErrorFor(404, null);

function readLastProject() {
  try {
    return globalThis.localStorage.getItem(lastProjectKey);
  } catch {
    return null;
  }
}

export function rememberProject(key: string) {
  try {
    globalThis.localStorage.setItem(lastProjectKey, key);
  } catch {
    // Storage can be blocked: the choice lasts for the page.
  }
}

/** Resolve the requested or remembered project against the readable directory. */
export function resolveProjectSelection(
  fromUrl: string | undefined,
  directory: readonly Project[] | undefined,
  error: ApiError | null,
): ProjectSelection {
  if (directory === undefined)
    return error === null ? { status: "loading" } : { status: "failed", error };

  const projects = directory.filter(({ archived }) => !archived);
  const key = fromUrl?.trim() ?? "";

  if (key !== "") {
    const project = projectByKey(projects, key);

    return project === undefined
      ? { status: "missing", projects }
      : { status: "selected", project, projects };
  }

  const remembered = readLastProject();

  const preferred =
    remembered === null ? undefined : projectByKey(projects, remembered);

  const project = preferred ?? projects[0];

  return project === undefined
    ? { status: "empty", projects }
    : { status: "selected", project, projects };
}

/** Project pickers share a directory and remember the choice across work pages. */
export function useProjectSelection(fromUrl: string | undefined) {
  const directory = useProjectDirectory();
  const error = directory.error === null ? null : toApiError(directory.error);

  return {
    selection: resolveProjectSelection(fromUrl, directory.data, error),
    refetch: directory.refetch,
    refreshFailed: directory.isRefetchError,
  };
}
