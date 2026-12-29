import { Link } from "@tanstack/react-router";
import { panelFrameClass } from "@/components/patterns/classes.ts";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { AccessPanel } from "./AccessPanel.tsx";
import type { AccessPageState } from "./use-access-page.ts";

interface AccessSelectionProps {
  readonly page: AccessPageState;
}

/** The requested initiative, or the state of the directory read that resolves it. */
export function AccessSelection({ page }: AccessSelectionProps) {
  const { initiatives, missingInitiative, selected } = page;

  if (selected !== null)
    return <AccessPanel page={page} initiative={selected} />;

  function refresh() {
    void initiatives.refetch();
  }

  if (missingInitiative && initiatives.isFetching)
    return (
      <Skeleton variant="rows" count={4} label="Loading initiative access" />
    );

  if (missingInitiative && initiatives.error !== null)
    return (
      <ProblemState
        error={toApiError(initiatives.error)}
        what="initiative list"
        onRetry={refresh}
      />
    );

  const createAction = page.canCreateInitiative ? (
    <Button asChild size="sm">
      <Link to="/initiatives" search={{ create: true }}>
        New initiative
      </Link>
    </Button>
  ) : null;

  return (
    <section className={`${panelFrameClass} px-4 sm:px-5`}>
      <EmptyState
        heading={
          missingInitiative ? "Initiative unavailable" : "No initiatives"
        }
        level={3}
        actions={
          missingInitiative ? (
            <Button size="sm" onClick={refresh}>
              Refresh initiatives
            </Button>
          ) : (
            createAction
          )
        }
      />
    </section>
  );
}
