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
  const support = useProjectEvidenceSupport();

  return (
    <>
      <Button asChild size="sm" variant="outline">
        <Link to="/issues" search={{ project: project.key }}>
          View issues
        </Link>
      </Button>
      {support === "available" && !project.archived ? (
        <Button asChild size="sm" variant="outline">
          <Link to="/project-evidence" search={{ project: project.key }}>
            Project evidence
          </Link>
        </Button>
      ) : null}
    </>
  );
}
