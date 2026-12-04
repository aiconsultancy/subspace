import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { ApiError } from "@/lib/api/errors.ts";
import { useSignInAgain } from "@/pages/issues/use-sign-in-again.ts";

import { NoProjects } from "./NoProjects.tsx";

/** A project the directory doesn't list, or lists as archived. */
const missingProject = new ApiError({
  kind: "notFound",
  status: 404,
  problem: null,
  correlationId: null,
});

export interface ProjectProblemProps {
  readonly loading: boolean;
  readonly error: ApiError | null;
  readonly noProjects: boolean;
  readonly missing: boolean;
  readonly onRetry: () => void;
}

/**
 * What the project issues page shows instead of a list: the directory
 * loading or failing, no projects, or a project that isn't available.
 * Null when the list can show.
 */
export function ProjectProblem({
  loading,
  error,
  noProjects,
  missing,
  onRetry,
}: ProjectProblemProps) {
  const signIn = useSignInAgain();

  if (error)
    return (
      <ProblemState
        error={error}
        what="project"
        onRetry={onRetry}
        onSignIn={signIn}
      />
    );

  if (loading)
    return <Skeleton variant="rows" count={8} label="Loading issues" />;

  if (noProjects) return <NoProjects />;

  if (missing) return <ProblemState error={missingProject} what="project" />;

  return null;
}
