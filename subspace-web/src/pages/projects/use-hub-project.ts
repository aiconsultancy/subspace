import {
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import type { Project } from "@/integrations/projects/types.ts";

/**
 * The project for the tabs of a page that reads it by key: as that read has
 * it or, while it loads or after it failed, as the directory lists it. None
 * once the project is gone.
 */
export function useHubProject(
  projectKey: string,
  {
    data,
    error,
  }: { readonly data: Project | undefined; readonly error: unknown },
) {
  const { data: projects = [] } = useProjectDirectory();

  return unlessGone(data ?? projectByKey(projects, projectKey), error);
}
