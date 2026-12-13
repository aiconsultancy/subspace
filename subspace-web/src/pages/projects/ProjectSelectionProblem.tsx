import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { missingProjectError } from "@/integrations/projects/selection.ts";

import { NoProjects } from "./NoProjects.tsx";

import type { ProjectSelection } from "@/integrations/projects/selection.ts";
import type { ReactElement } from "react";

export interface ProjectSelectionProblemProps {
  readonly selection: ProjectSelection;
  readonly loading: ReactElement;
  readonly directoryLabel?: string;
  readonly onRetry: () => void;
}

/**
 * The directory loading or failing, no projects, or an unavailable project.
 */
export function ProjectSelectionProblem({
  selection,
  loading,
  directoryLabel = "project",
  onRetry,
}: ProjectSelectionProblemProps) {
  if (selection.status === "failed")
    return (
      <ProblemState
        error={selection.error}
        what={directoryLabel}
        onRetry={onRetry}
      />
    );

  if (selection.status === "loading") return loading;

  if (selection.status === "empty") return <NoProjects />;

  if (selection.status === "missing")
    return <ProblemState error={missingProjectError} what="project" />;

  return null;
}
