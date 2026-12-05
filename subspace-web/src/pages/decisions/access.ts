/** What the signed-in person may do on the decisions pages. */
import { sortByName } from "@/integrations/identity/identity.ts";
import { canEditWorkIn } from "@/integrations/issues/access.ts";

import type { Identity } from "@/integrations/identity/identity.ts";
import type { Project } from "@/integrations/projects/types.ts";

/** The projects to filter the log by, by name. */
export function projectChoices(projects: readonly Project[]) {
  return sortByName(projects).map(({ key, name }) => ({ key, name }));
}

/** Live projects the person can log decisions in, by name. */
export function loggableProjects(
  identity: Identity,
  projects: readonly Project[],
) {
  return sortByName(
    projects.filter((project) => canEditWorkIn(identity, project)),
  );
}

/** The initiatives the person can view but change nothing in, by name. */
export function viewOnlyInitiatives(identity: Identity) {
  if (identity.me.isAdmin) return [];

  return identity.initiatives
    .filter((initiative) => initiative.access?.canEditWork === false)
    .map((initiative) => initiative.name);
}
