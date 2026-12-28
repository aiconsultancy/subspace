/** Who may create and archive the pages of a home, as the API decides it. */
import { accessFor } from "@/integrations/identity/identity.ts";
import { canEditWorkIn } from "@/integrations/issues/access.ts";

import { maxDocumentLevels } from "./types.ts";

import type { Identity } from "@/integrations/identity/identity.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { ProjectDocument } from "./types.ts";

/** The project's lead or an administrator, while the project takes changes. */
export function canManageProjectPages(
  identity: Identity,
  project: Project | undefined,
) {
  return (
    canEditWorkIn(identity, project) &&
    (identity.me.isAdmin || identity.me.userId === project?.leadId)
  );
}

/**
 * The initiative's owner or an administrator. In scoped mode the person's
 * list holds every active initiative they can open, so one that is not in it
 * is archived. In organisation mode it holds only their memberships.
 */
function managesInitiative({ me, initiatives }: Identity, id: string) {
  const listed = initiatives.find((initiative) => initiative.id === id);

  if (me.isAdmin)
    return listed !== undefined || me.initiativeAccessMode === "organisation";

  return (
    listed?.access?.role === "owner" ||
    listed?.access?.canManageSettings === true
  );
}

/**
 * Whether the person manages a document's home. One without a home belongs
 * to administrators. `homeProject` is the home, when that is a project the
 * person can open.
 */
function managesHome(
  identity: Identity,
  home: ProjectDocument["home"],
  homeProject: Project | undefined,
) {
  switch (home?.kind) {
    case "project": {
      return canManageProjectPages(identity, homeProject);
    }

    case "initiative": {
      return managesInitiative(identity, home.id);
    }

    case undefined: {
      return identity.me.isAdmin;
    }
  }
}

/**
 * Whether the person may add a page below a document. Only a project's
 * page is offered one: a new page is edited in its home project.
 */
export function canAddChildPage(
  identity: Identity,
  { archivedAt, path }: Pick<ProjectDocument, "archivedAt" | "path">,
  homeProject: Project | undefined,
) {
  // The path holds the pages above, so the document is one level below them.
  return (
    archivedAt === null &&
    path.length + 1 < maxDocumentLevels &&
    canManageProjectPages(identity, homeProject)
  );
}

/**
 * Why the person can't comment on a document; null when they may. It takes
 * the right to change work in the home. Only the API knows who may change a
 * document without one.
 */
export function commentsReadOnly(
  identity: Identity,
  { home, archivedAt }: Pick<ProjectDocument, "home" | "archivedAt">,
  homeProject: Project | undefined,
) {
  if (archivedAt !== null)
    return "Comments are read-only while the document is archived.";

  if (homeProject?.archived === true)
    return "Comments are read-only while the project is archived.";

  const writable =
    home === null ||
    (home.kind === "project"
      ? canEditWorkIn(identity, homeProject)
      : accessFor(identity, home.id)?.canEditWork === true);

  return writable ? null : "Viewers can read comments but not add them.";
}

export function canUnarchive(
  identity: Identity,
  { home, archivedAt }: Pick<ProjectDocument, "home" | "archivedAt">,
  homeProject: Project | undefined,
) {
  return archivedAt !== null && managesHome(identity, home, homeProject);
}
