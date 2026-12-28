/** How the app names the project or initiative a document belongs to. */
import type { DocumentHome } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export function projectLabel({ key, name }: Pick<Project, "key" | "name">) {
  return `${key} · ${name}`;
}

/** "PLAT · Platform API" or "Research initiative"; any other home by its name. */
export function homeLabel(home: DocumentHome, project: Project | undefined) {
  if (project !== undefined) return projectLabel(project);

  return home?.kind === "initiative"
    ? `${home.name} initiative`
    : (home?.name ?? null);
}
