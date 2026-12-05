/** Which project the issues page opens, and remembering the last one chosen. */
import { projectByKey } from "@/integrations/projects/directory.ts";

import type { Project } from "@/integrations/projects/types.ts";

const lastProjectKey = "subspace.issues.project";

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

/** The URL's project (trimmed, upper case), else the last chosen if still listed, else the first. */
function chosenProjectKey(
  fromUrl: string | undefined,
  projects: readonly Project[],
) {
  const key = fromUrl?.trim().toUpperCase() ?? "";

  if (key !== "") return key;

  const open = projects.filter((project) => !project.archived);
  const last = readLastProject();
  const remembered = last === null ? undefined : projectByKey(open, last);

  return (remembered ?? open[0])?.key ?? null;
}

/**
 * The key the page opens and its project, unless the directory doesn't list
 * it or lists it as archived.
 */
export function chooseProject(
  fromUrl: string | undefined,
  projects: readonly Project[],
) {
  const key = chosenProjectKey(fromUrl, projects);
  const found = key === null ? undefined : projectByKey(projects, key);

  return { key, project: found?.archived === true ? undefined : found };
}
