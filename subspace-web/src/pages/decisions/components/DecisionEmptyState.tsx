import { NoProjects } from "@/pages/projects/NoProjects.tsx";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { Button } from "@/components/ui/button.tsx";
import { hasFilters } from "@/pages/decisions/filters.ts";
import { describeStatus } from "@/lib/format/statuses.ts";

import type { ReactNode } from "react";
import type { DecisionFilters } from "@/integrations/decisions/types.ts";

/** Explains why the current selection has no decisions. */
export function DecisionEmptyState({
  filters,
  projectName,
  allProjects,
  onClearFilters,
}: {
  readonly filters: DecisionFilters;
  /** The one project the log shows, once its name is known. */
  readonly projectName: string | undefined;
  /** The button that leads to every project, where the page needs one. */
  readonly allProjects: ReactNode;
  readonly onClearFilters: () => void;
}) {
  if (filters.projectIds?.length === 0) return <NoProjects />;

  if (hasFilters(filters))
    return (
      <EmptyState
        framed
        icon="decisions"
        heading="No decisions match"
        actions={
          <>
            <Button size="sm" variant="outline" onClick={onClearFilters}>
              Clear filters
            </Button>
            {allProjects}
          </>
        }
      >
        Try another search, or clear the filters.
      </EmptyState>
    );

  const place = projectName ?? filters.project ?? "the projects you can see";

  if (filters.status === null)
    return (
      <EmptyState
        framed
        icon="decisions"
        heading="No decisions yet"
        actions={allProjects}
      >
        Decisions logged in {place} appear here.
      </EmptyState>
    );

  const label = describeStatus("decision", filters.status).label;

  return (
    <EmptyState
      framed
      icon="decisions"
      heading={`No ${label.toLocaleLowerCase("en-GB")} decisions`}
      actions={allProjects}
    >
      {label} decisions in {place} appear here.
    </EmptyState>
  );
}
