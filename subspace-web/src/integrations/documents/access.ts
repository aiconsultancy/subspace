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
 * Whether the person manages a document's home. An initiative's pages belong
 * to its owner or an administrator, and one without a home to administrators.
 * `homeProject` is the home, when that is a project the person can open.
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
      return accessFor(identity, home.id)?.canManageSettings === true;
    }

    case undefined: {
      return identity.me.isAdmin;
    }
  }
}

/** Whether the person may add a page below a document. One without a home can't have child pages. */
export function canAddChildPage(
  identity: Identity,
  {
    home,
    archivedAt,
    path,
  }: Pick<ProjectDocument, "home" | "archivedAt" | "path">,
  homeProject: Project | undefined,
) {
  // The path holds the pages above, so the document is one level below them.
  return (
    home !== null &&
    archivedAt === null &&
    path.length + 1 < maxDocumentLevels &&
    managesHome(identity, home, homeProject)
  );
}

export function canUnarchive(
  identity: Identity,
  { home, archivedAt }: Pick<ProjectDocument, "home" | "archivedAt">,
  homeProject: Project | undefined,
) {
  return archivedAt !== null && managesHome(identity, home, homeProject);
}
