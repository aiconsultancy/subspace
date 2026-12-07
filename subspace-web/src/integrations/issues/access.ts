/** What the signed-in person may do with issues, per project. */
import { accessFor } from "@/integrations/identity/identity.ts";

import type { Identity } from "@/integrations/identity/identity.ts";
import type { Project } from "@/integrations/projects/types.ts";

/**
 * True when the person can change work (issues, comments, decisions) in
 * the project: edit rights in its initiative, and the project is not
 * archived.
 */
export function canEditWorkIn(
  identity: Identity,
  project:
    | Pick<Project, "archived" | "initiativeId" | "access">
    | null
    | undefined,
) {
  if (!project || project.archived) return false;

  return accessForProject(identity, project)?.canEditWork === true;
}

export function accessForProject(
  identity: Identity,
  project: Pick<Project, "initiativeId" | "access">,
) {
  return project.access ?? accessFor(identity, project.initiativeId);
}

/** The projects the person can create issues in. */
export function editableProjects(
  identity: Identity,
  projects: readonly Project[],
) {
  return projects.filter((project) => canEditWorkIn(identity, project));
}

/** True when the person can edit work in at least one initiative they see. */
export function canEditAnywhere(identity: Identity) {
  if (identity.me.isAdmin) return true;

  if (identity.me.initiativeAccessMode === "organisation") return true;

  return identity.initiatives.some(
    (initiative) => accessFor(identity, initiative.id)?.canEditWork === true,
  );
}

/**
 * The initiatives a viewer can see, by name, for the read-only notice. A
 * sub-initiative inherited from a listed parent is left out.
 */
export function viewedInitiativeNames(identity: Identity) {
  const listed = new Set(identity.initiatives.map((item) => item.id));

  return identity.initiatives
    .filter((initiative) => {
      const parent = initiative.access?.fromInitiativeId ?? null;

      return parent === null || !listed.has(parent);
    })
    .map((initiative) => initiative.name);
}
