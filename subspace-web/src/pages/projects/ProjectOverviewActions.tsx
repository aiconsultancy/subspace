import { Link } from "@tanstack/react-router";

import { Button } from "@/components/ui/button.tsx";
import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";

import type { Project } from "@/integrations/projects/types.ts";

/** Links to the project's issues and the available evidence view. */
export function ProjectOverviewActions({
  project,
}: {
  readonly project: Project;
}) {
  const supported = useProjectEvidenceSupport();

  return (
    <>
      <Button asChild size="sm" variant="outline">
        <Link to="/issues" search={{ project: project.key }}>
          View issues
        </Link>
      </Button>
      {supported && !project.archived ? (
        <Button asChild size="sm" variant="outline">
          <Link to="/project-evidence" search={{ project: project.key }}>
            Project evidence
          </Link>
        </Button>
      ) : null}
      <Button asChild size="sm" variant="outline">
        <Link
          to="/projects/$projectKey/settings"
          params={{ projectKey: project.key }}
        >
          Project settings
        </Link>
      </Button>
    </>
  );
}
