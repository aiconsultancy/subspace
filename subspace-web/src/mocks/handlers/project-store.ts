import { workflows as seeds } from "@/mocks/fixtures/issues.ts";
import { projects as initial } from "@/mocks/fixtures/projects.ts";
import { emitLive, onMockReset } from "@/mocks/state.ts";

import type { Project } from "@/integrations/projects/types.ts";

export const projects = [...initial];
export const workflows = { ...seeds };

onMockReset(() => {
  projects.splice(0, projects.length, ...initial);
  Object.assign(workflows, seeds);
});

/** Replace the snapshot so fixtures and previously read versions stay intact. */
export function saveProject(project: Project, patch: Partial<Project>) {
  const saved = {
    ...project,
    ...patch,
    version: project.version + 1,
    updatedAt: new Date().toISOString(),
  };

  projects[projects.findIndex((item) => item.id === project.id)] = saved;
  emitLive({
    event: "projectEvidenceChanged",
    data: { projectKey: project.key },
  });

  return saved;
}
