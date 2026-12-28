import { useProjectDirectory } from "@/integrations/projects/directory.ts";

import type { DocumentHome } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export function projectLabel({ key, name }: Pick<Project, "key" | "name">) {
  return `${key} · ${name}`;
}

/** "PLAT · Platform API" or "Research initiative"; any other home by its name. */
function homeLabel(home: DocumentHome, project: Project | undefined) {
  if (project !== undefined) return projectLabel(project);

  return home?.kind === "initiative"
    ? `${home.name} initiative`
    : (home?.name ?? null);
}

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
