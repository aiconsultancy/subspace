import { getRouteApi } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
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
  const { hasEvidence } = route.useSearch();

  return (
    <>
      <ProjectSelect
        projects={projects}
        current={current}
        onSelect={(next) => {
          rememberProject(next);
          void navigate({
            search: (previous) => ({
              ...previous,
              project: next,
            }),
          });
        }}
      />
      {hasEvidence === undefined ? null : (
        <Button
          variant="outline"
          size="sm"
          className="rounded-full"
          aria-label={
            hasEvidence
              ? "Remove Has evidence filter"
              : "Remove No evidence filter"
          }
          onClick={() => {
            void navigate({
              search: (previous) => ({
                ...previous,
                hasEvidence: undefined,
              }),
            });
          }}
        >
          {hasEvidence ? "Has evidence" : "No evidence"}
          <Icon name="close" size={14} />
        </Button>
      )}
    </>
  );
}
