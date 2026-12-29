import { panelFrameClass } from "@/components/patterns/classes.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { ShowMore } from "@/components/patterns/ShowMore.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { missingProjectError } from "@/integrations/projects/selection.ts";

import { DecisionEmptyState } from "./DecisionEmptyState.tsx";
import { DecisionRow } from "./DecisionRow.tsx";

import type {
  Decision,
  DecisionFilters,
} from "@/integrations/decisions/types.ts";
import type { DecisionRowProps } from "./DecisionRow.tsx";

export interface DecisionListProps extends Pick<
  DecisionRowProps,
  "returnSearch"
> {
  readonly filters: DecisionFilters;
  readonly projectName: string | undefined;
  /** The person can open no project with the key in the address. */
  readonly projectMissing: boolean;
  readonly decisions: readonly Decision[] | undefined;
  /** The first page or the counts failed, with nothing to show. */
  readonly error: unknown;
  readonly showProject: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  /** "Show more" failed: the rows stay and a note says why. */
  readonly moreError: unknown;
  readonly onMore: () => void;
  readonly onRetry: () => void;
  readonly onClearFilters: () => void;
  /** Given when the project asked for cannot be named. */
  readonly onAllProjects: (() => void) | undefined;
}

function moreMessage(error: unknown) {
  return toApiError(error).kind === "invalid"
    ? "The list changed. Reload the page to see the latest decisions."
    : "More decisions did not load. Try again.";
}

/** The log's rows, or its skeleton, empty or problem state, and the pager. */
export function DecisionList({
  filters,
  returnSearch,
  projectName,
  projectMissing,
  decisions,
  error,
  showProject,
  hasMore,
  loadingMore,
  moreError,
  onMore,
  onRetry,
  onClearFilters,
  onAllProjects,
}: DecisionListProps) {
  if (decisions === undefined && error === null)
    return <Skeleton variant="rows" count={6} label="Loading decisions" />;

  const allProjects = onAllProjects ? (
    <Button size="sm" variant="outline" onClick={onAllProjects}>
      Show all projects
    </Button>
  ) : undefined;

  if (decisions === undefined || (decisions.length === 0 && projectMissing)) {
    const problem = projectMissing ? missingProjectError : toApiError(error);
    const noProject = problem.kind === "notFound" && filters.project !== null;

    return (
      <ProblemState
        error={problem}
        what={noProject ? "project" : "page"}
        onRetry={onRetry}
        actions={allProjects}
      />
    );
  }

  if (decisions.length === 0)
    return (
      <DecisionEmptyState
        filters={filters}
        projectName={projectName}
        allProjects={allProjects}
        onClearFilters={onClearFilters}
      />
    );

  return (
    <>
      <ul
        aria-label="Decisions"
        className={`${panelFrameClass} @container overflow-hidden`}
      >
        {decisions.map((decision) => (
          <DecisionRow
            key={decision.id}
            decision={decision}
            returnSearch={returnSearch}
            showProject={showProject}
          />
        ))}
      </ul>
      <ShowMore
        hasMore={hasMore}
        loading={loadingMore}
        problem={moreError === null ? null : moreMessage(moreError)}
        onMore={onMore}
      />
    </>
  );
}
