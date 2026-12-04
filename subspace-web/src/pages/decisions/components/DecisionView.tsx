import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Link } from "@tanstack/react-router";

import { toApiError } from "@/lib/api/errors.ts";
import { Breadcrumbs } from "@/components/patterns/Breadcrumbs.tsx";
import { Button } from "@/components/ui/button.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useDecisionPage } from "@/pages/decisions/use-decision-page.ts";

import { DecisionContent } from "./DecisionContent.tsx";

export interface DecisionViewProps {
  /** The decision's ID or UUID, as in the address. */
  readonly reference: string;
  readonly logged: boolean;
}

/** One decision's page: header, breadcrumbs, announcements and the content. */
export function DecisionView({ reference, logged }: DecisionViewProps) {
  const page = useDecisionPage(reference);
  const { decision } = page;
  const identifier = decision.data?.identifier ?? reference;

  const failed =
    decision.data === undefined && decision.isError && !decision.isFetching;

  return (
    <>
      <PageHeader title={identifier} description="Decision" />
      <Breadcrumbs
        items={[
          { label: "Decisions", to: "/decisions" },
          { label: identifier },
        ]}
      />
      <output aria-live="polite" className="sr-only">
        {page.announcement}
      </output>
      <RefreshNotice
        failed={decision.data !== undefined && decision.isRefetchError}
      />
      {failed ? (
        <ProblemState
          error={toApiError(decision.error)}
          what="decision"
          onRetry={() => {
            void decision.refetch();
          }}
          actions={
            toApiError(decision.error).kind === "notFound" ? (
              <Button asChild size="sm" variant="outline">
                <Link to="/decisions" search={{ status: "all" }}>
                  All decisions
                </Link>
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {!failed && decision.data === undefined ? (
        <Skeleton variant="rows" count={6} label="Loading decision" />
      ) : null}
      {decision.data === undefined ? null : (
        <DecisionContent
          key={page.generation}
          page={page}
          decision={decision.data}
          reference={reference}
          logged={logged}
        />
      )}
    </>
  );
}
