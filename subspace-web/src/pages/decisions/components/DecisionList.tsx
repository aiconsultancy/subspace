import { describeStatus } from "@/lib/format/statuses.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { Button } from "@/components/ui/button.tsx";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import { hasFilters } from "@/pages/decisions/filters.ts";
import { DecisionRow } from "./DecisionRow.tsx";

import type {
  Decision,
  DecisionFilters,
} from "@/integrations/decisions/types.ts";

export interface DecisionListProps {
  readonly filters: DecisionFilters;
  readonly decisions: readonly Decision[] | undefined;
  /** The first page or the counts failed, with nothing to show. */
  readonly error: unknown;
  readonly lifecycle: boolean;
  readonly showProject: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  /** "Show more" failed: the rows stay and a note says why. */
  readonly moreError: unknown;
  readonly onMore: () => void;
  readonly onRetry: () => void;
  readonly onSignIn: () => void;
  readonly onClearFilters: () => void;
}

function emptyState(filters: DecisionFilters, onClearFilters: () => void) {
  if (hasFilters(filters))
    return (
      <EmptyState
        framed
        icon="decisions"
        heading="No decisions match"
        actions={
          <Button size="sm" variant="outline" onClick={onClearFilters}>
            Clear filters
          </Button>
        }
      >
        Try another search, or clear the filters.
      </EmptyState>
    );

  if (filters.status === null)
    return (
      <EmptyState framed icon="decisions" heading="No decisions yet">
        Decisions logged in the projects you can see appear here.
      </EmptyState>
    );

  const label = describeStatus("decision", filters.status).label;

  return (
    <EmptyState
      framed
      icon="decisions"
      heading={`No ${label.toLocaleLowerCase("en-GB")} decisions`}
    >
      {label} decisions in the projects you can see appear here.
    </EmptyState>
  );
}

function moreMessage(error: unknown) {
  return toApiError(error).kind === "invalid"
    ? "The list changed. Reload the page to see the latest decisions."
    : "More decisions did not load. Try again.";
}

/** The log's rows, or its skeleton, empty or problem state, and the pager. */
export function DecisionList({
  filters,
  decisions,
  error,
  lifecycle,
  showProject,
  hasMore,
  loadingMore,
  moreError,
  onMore,
  onRetry,
  onSignIn,
  onClearFilters,
}: DecisionListProps) {
  if (decisions === undefined && error !== null)
    return (
      <ProblemState
        error={toApiError(error)}
        what="page"
        onRetry={onRetry}
        onSignIn={onSignIn}
      />
    );

  if (decisions === undefined)
    return <Skeleton variant="rows" count={6} label="Loading decisions" />;

  if (decisions.length === 0) return emptyState(filters, onClearFilters);

  return (
    <>
      <ul
        aria-label="Decisions"
        className="overflow-hidden rounded-lg border border-line bg-background"
      >
        {decisions.map((decision) => (
          <DecisionRow
            key={decision.id}
            decision={decision}
            lifecycle={lifecycle}
            showProject={showProject}
          />
        ))}
      </ul>
      {hasMore ? (
        <div className="mt-4 flex justify-center">
          <Button
            size="sm"
            variant="outline"
            disabled={loadingMore}
            onClick={onMore}
          >
            {loadingMore ? "Loading…" : "Show more"}
          </Button>
        </div>
      ) : null}
      {moreError === null ? null : (
        <p role="alert" className="mt-2 text-center text-[13px] text-danger">
          {moreMessage(moreError)}
        </p>
      )}
    </>
  );
}
