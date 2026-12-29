import { apiErrorFor, toApiError } from "@/lib/api/errors.ts";

import { useWorkDirectory } from "./work-directory.ts";
import { projectByKey } from "./directory.ts";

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
const localChange = "subspace:last-project";
export const allProjects = "all";
let inMemory: string | null = null;

export const missingProjectError = apiErrorFor(404, null);

export function readLastProject() {
  try {
    return inMemory ?? globalThis.localStorage.getItem(lastProjectKey);
  } catch {
    return inMemory;
  }
}

export function subscribeToLastProject(notify: () => void) {
  const onStorage = ({ key }: StorageEvent) => {
    if (key === lastProjectKey || key === null) {
      inMemory = null;
      notify();
    }
  };

  globalThis.addEventListener("storage", onStorage);
  globalThis.addEventListener(localChange, notify);

  return () => {
    globalThis.removeEventListener("storage", onStorage);
    globalThis.removeEventListener(localChange, notify);
  };
}

export function rememberProject(key: string) {
  try {
    globalThis.localStorage.setItem(lastProjectKey, key);
    inMemory = null;
  } catch {
    inMemory = key;
  }

  globalThis.dispatchEvent(new Event(localChange));
}

/** Resolve the requested or remembered project against the readable directory. */
export function resolveProjectSelection(
  fromUrl: string | undefined,
  directory: readonly Project[] | undefined,
  error: ApiError | null,
  remembered = readLastProject(),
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

  const preferred =
    remembered === null || remembered === allProjects
      ? undefined
      : projectByKey(projects, remembered);

  const project = preferred ?? projects[0];

  return project === undefined
    ? { status: "empty", projects }
    : { status: "selected", project, projects };
}

/** Project pickers share a directory and remember the choice across work pages. */
export function useProjectSelection(
  fromUrl: string | undefined,
  inProject: boolean,
) {
  const directory = useWorkDirectory(inProject, fromUrl?.trim());
  const error = directory.error === null ? null : toApiError(directory.error);
  const selection = resolveProjectSelection(fromUrl, directory.data, error);

  return {
    linkedInitiativeId:
      selection.status === "selected"
        ? directory.outsideProject?.initiativeId
        : undefined,
    selection,
    refetch: directory.refetch,
    refreshFailed: directory.isRefetchError,
  };
}
