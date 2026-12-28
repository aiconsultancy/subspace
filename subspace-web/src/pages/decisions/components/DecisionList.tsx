import { panelFrameClass } from "@/components/patterns/classes.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { ShowMore } from "@/components/patterns/ShowMore.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import { DecisionEmptyState } from "./DecisionEmptyState.tsx";
import { DecisionRow } from "./DecisionRow.tsx";

import type {
  Decision,
  DecisionFilters,
} from "@/integrations/decisions/types.ts";

export interface DecisionListProps {
  readonly filters: DecisionFilters;
  readonly projectName: string | undefined;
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
}

function moreMessage(error: unknown) {
  return toApiError(error).kind === "invalid"
    ? "The list changed. Reload the page to see the latest decisions."
    : "More decisions did not load. Try again.";
}

/** The log's rows, or its skeleton, empty or problem state, and the pager. */
export function DecisionList({
  filters,
  projectName,
  decisions,
  error,
  showProject,
  hasMore,
  loadingMore,
  moreError,
  onMore,
  onRetry,
  onClearFilters,
}: DecisionListProps) {
  if (decisions === undefined && error !== null)
    return (
      <ProblemState error={toApiError(error)} what="page" onRetry={onRetry} />
    );

  if (decisions === undefined)
    return <Skeleton variant="rows" count={6} label="Loading decisions" />;

  if (decisions.length === 0)
    return (
      <DecisionEmptyState
        filters={filters}
        projectName={projectName}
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
