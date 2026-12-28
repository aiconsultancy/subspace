import { useProjectDirectory } from "@/integrations/projects/directory.ts";

import { homeLabel } from "./document-home.ts";

import type { DocumentHome } from "@/integrations/documents/types.ts";

/**
 * A document's home: the project, if it is one that the person's directory
 * lists, and the label, which is null without a home.
 */
export function useDocumentHome(home: DocumentHome) {
  const directory = useProjectDirectory();

  const project =
    home?.kind === "project"
      ? directory.data?.find(({ id }) => id === home.id)
      : undefined;

  return { project, label: homeLabel(home, project) };
}
