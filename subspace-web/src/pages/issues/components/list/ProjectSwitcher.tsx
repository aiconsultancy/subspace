import { getRouteApi } from "@tanstack/react-router";

import { rememberProject } from "@/pages/issues/project-choice.ts";

import { ProjectSelect } from "./ProjectSelect.tsx";

import type { Project } from "@/integrations/projects/types.ts";

const route = getRouteApi("/_shell/issues/");

export interface ProjectSwitcherProps {
  readonly projects: readonly Project[];
  readonly current: string | null;
}

/** The project select, kept in the URL and remembered for the next visit. */
export function ProjectSwitcher({ projects, current }: ProjectSwitcherProps) {
  const navigate = route.useNavigate();

  return (
    <ProjectSelect
      projects={projects}
      current={current}
      onSelect={(next) => {
        rememberProject(next);
        void navigate({
          search: (previous) => ({
            project: next,
            view: previous.view,
            layout: previous.layout,
          }),
        });
      }}
    />
  );
}
