/** Who may create and archive the pages of a home, as the API decides it. */
import { accessFor } from "@/integrations/identity/identity.ts";
import { canEditWorkIn } from "@/integrations/issues/access.ts";

import { maxDocumentLevels } from "./tree.ts";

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
 * Whether the person may add a page below a document. An initiative's pages
 * belong to its owner or an administrator. A document without a home can't
 * have child pages. `homeProject` is the home, when that is a project the
 * person can open.
 */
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
  if (archivedAt !== null || path.length + 1 >= maxDocumentLevels) return false;

  switch (home?.kind) {
    case "project": {
      return canManageProjectPages(identity, homeProject);
    }

    case "initiative": {
      return accessFor(identity, home.id)?.canManageSettings === true;
    }

    case undefined: {
      return false;
    }
  }
}
