/** Who may create and archive the pages of a home, as the API decides it. */
import { accessFor } from "@/integrations/identity/identity.ts";
import {
  accessForProject,
  canEditWorkIn,
} from "@/integrations/issues/access.ts";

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
 * Whether an initiative that the person can open is archived, as far as their
 * list tells. In scoped mode it holds every active one, and in organisation
 * mode only their memberships.
 */
function isArchivedInitiative({ me, initiatives }: Identity, id: string) {
  return (
    me.initiativeAccessMode !== "organisation" &&
    !initiatives.some((initiative) => initiative.id === id)
  );
}

/** The initiative's owner or an administrator. */
function managesInitiative(identity: Identity, id: string) {
  const { me, initiatives } = identity;

  if (me.isAdmin) return !isArchivedInitiative(identity, id);

  const listed = initiatives.find((initiative) => initiative.id === id);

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
 * Why the person can't comment on a document; null when they may, and while
 * only the API knows. It takes the right to change work in the home.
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

  const initiative = home?.kind === "initiative" ? home.id : null;

  if (initiative !== null && isArchivedInitiative(identity, initiative))
    return "Comments are read-only while the initiative is archived.";

  const access = homeProject
    ? accessForProject(identity, homeProject)
    : accessFor(identity, initiative);

  return access?.canEditWork === false
    ? "Viewers can read comments but not add them."
    : null;
}

export function canUnarchive(
  identity: Identity,
  { home, archivedAt }: Pick<ProjectDocument, "home" | "archivedAt">,
  homeProject: Project | undefined,
) {
  return archivedAt !== null && managesHome(identity, home, homeProject);
}
