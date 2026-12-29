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
  const { decision, record } = page;
  const identifier = record?.identifier ?? reference;

  const failed =
    record === undefined && decision.isError && !decision.isFetching;

  return (
    <>
      <PageHeader title={identifier} description="Decision" width="full" />
      <Breadcrumbs
        items={[
          page.origin ?? { label: "Decisions", to: "/decisions" },
          { label: identifier },
        ]}
      />
      <output aria-live="polite" className="sr-only">
        {page.announcement}
      </output>
      <RefreshNotice failed={record !== undefined && decision.isRefetchError} />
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
      {!failed && record === undefined ? (
        <Skeleton variant="rows" count={6} label="Loading decision" />
      ) : null}
      {record === undefined ? null : (
        <DecisionContent
          key={page.generation}
          page={page}
          decision={record}
          reference={reference}
          logged={logged}
        />
      )}
    </>
  );
}
