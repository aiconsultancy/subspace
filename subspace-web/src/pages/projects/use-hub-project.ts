import { useParams } from "@tanstack/react-router";

import {
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import type { Project } from "@/integrations/projects/types.ts";

export interface ProjectRead {
  readonly data: Project | undefined;
  readonly error: unknown;
}

/** Show tabs while loading, then use the readable project from the detail or directory. */
export function useHubProject(query?: ProjectRead) {
  const { projectKey } = useParams({ strict: false });
  const key = projectKey?.trim().toUpperCase();
  const directory = useProjectDirectory();
  const availableKey = unlessGone(key, query?.error);

  const project = availableKey
    ? (query?.data ?? projectByKey(directory.data ?? [], availableKey))
    : undefined;

  return {
    key,
    project,
    tabKey: project || directory.data === undefined ? availableKey : undefined,
  };
}
