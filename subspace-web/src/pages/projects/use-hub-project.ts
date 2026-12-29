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

/** The path fixes the tabs immediately. Use the directory for names, even on archived tabs. */
export function useHubProject(query?: ProjectRead) {
  const { projectKey } = useParams({ strict: false });
  const key = projectKey?.trim().toUpperCase();
  const { data: projects = [] } = useProjectDirectory();

  const project = key
    ? unlessGone(query?.data ?? projectByKey(projects, key), query?.error)
    : undefined;

  return { key, project };
}
