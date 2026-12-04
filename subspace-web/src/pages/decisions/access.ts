/** What the signed-in person may do on the decisions pages. */
import { accessFor } from "@/integrations/identity/identity.ts";
import { projectByKey } from "@/integrations/projects/directory.ts";

import type { Identity } from "@/integrations/identity/identity.ts";
import type { Project } from "@/integrations/projects/types.ts";

const collator = new Intl.Collator("en-GB", { sensitivity: "base" });

export function byName<T extends { readonly name: string }>(
  items: readonly T[],
) {
  return items.toSorted((a, b) => collator.compare(a.name, b.name));
}

/** May the person change work (answer, log) in this project? */
export function canChangeWork(
  identity: Identity,
  project: Project | undefined,
) {
  if (!project) return false;

  return accessFor(identity, project.initiativeId)?.canEditWork === true;
}

/** Live projects the person can log decisions in, by name. */
export function loggableProjects(
  identity: Identity,
  projects: readonly Project[],
) {
  return byName(
    projects.filter(
      (project) => !project.archived && canChangeWork(identity, project),
    ),
  );
}

/** The initiatives the person can view but change nothing in, by name. */
export function viewOnlyInitiatives(identity: Identity) {
  if (identity.me.isAdmin) return [];

  return identity.initiatives
    .filter((initiative) => initiative.access?.canEditWork === false)
    .map((initiative) => initiative.name);
}

/** Does the person only view the project with this key (rather than change work)? */
export function viewsOnly(
  identity: Identity,
  projects: readonly Project[],
  key: string,
) {
  const project = projectByKey(projects, key);

  return project !== undefined && !canChangeWork(identity, project);
}
