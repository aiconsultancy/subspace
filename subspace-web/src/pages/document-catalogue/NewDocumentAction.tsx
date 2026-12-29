import { canManageProjectPages } from "@/integrations/documents/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { NewDocumentButton } from "@/pages/documents/NewDocumentButton.tsx";

import type { DocumentSearch } from "@/lib/document-search.ts";
import type { Project } from "@/integrations/projects/types.ts";

/** The Documents page's header action, for people who may add to the project on screen. */
export function NewDocumentAction({
  project,
  projects,
  search,
}: {
  readonly project: Project;
  readonly projects: readonly Project[];
  readonly search: DocumentSearch;
}) {
  const identity = useIdentity();

  if (!canManageProjectPages(identity, project)) return null;

  const homes = projects.filter((item) =>
    canManageProjectPages(identity, item),
  );

  return <NewDocumentButton target={{ kind: "top", project, homes, search }} />;
}
