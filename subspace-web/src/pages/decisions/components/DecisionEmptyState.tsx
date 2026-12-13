import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { Button } from "@/components/ui/button.tsx";
import { hasFilters } from "@/pages/decisions/filters.ts";
import { describeStatus } from "@/lib/format/statuses.ts";

import type { DecisionFilters } from "@/integrations/decisions/types.ts";

/** Explains why the current selection has no decisions. */
export function DecisionEmptyState({
  filters,
  onClearFilters,
}: {
  readonly filters: DecisionFilters;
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
