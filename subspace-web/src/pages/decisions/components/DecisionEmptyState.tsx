import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { Button } from "@/components/ui/button.tsx";
import { hasFilters } from "@/pages/decisions/filters.ts";
import { describeStatus } from "@/lib/format/statuses.ts";

import type { DecisionFilters } from "@/integrations/decisions/types.ts";

/** Explains why the current selection has no decisions. */
export function DecisionEmptyState({
  filters,
  projectName,
  onClearFilters,
}: {
  readonly filters: DecisionFilters;
  /** The one project the log shows, if it does. */
  readonly projectName: string | undefined;
  readonly onClearFilters: () => void;
}) {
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

  const place = projectName ?? "the projects you can see";

  if (filters.status === null)
    return (
      <EmptyState framed icon="decisions" heading="No decisions yet">
        Decisions logged in {place} appear here.
      </EmptyState>
    );

  const label = describeStatus("decision", filters.status).label;

  return (
    <EmptyState
      framed
      icon="decisions"
      heading={`No ${label.toLocaleLowerCase("en-GB")} decisions`}
    >
      {label} decisions in {place} appear here.
    </EmptyState>
  );
}
