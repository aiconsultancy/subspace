import { Link } from "@tanstack/react-router";

import {
  panelClass,
  panelFrameClass,
  textLinkClass,
} from "@/components/patterns/classes.ts";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { DecisionRow } from "@/pages/decisions/components/DecisionRow.tsx";

import { OverviewRetry } from "./OverviewRetry.tsx";

import type { Decision } from "@/integrations/decisions/types.ts";
import type { OverviewQuery } from "./OverviewRetry.tsx";

const rowLimit = 5;

export interface DecisionsPanelProps {
  readonly projectKey: string;
  readonly query: OverviewQuery<Decision> & { readonly hasNextPage: boolean };
}

/**
 * The project's open decisions, newest first, with a link to all of them.
 * Like the trackers, it shows only when there are some or a read failed,
 * and then stays, even when a retry finds none.
 */
export function DecisionsPanel({ projectKey, query }: DecisionsPanelProps) {
  const open = query.data ?? [];

  if (open.length === 0 && query.errorUpdatedAt === 0) return null;

  return (
    <section
      aria-labelledby="decisions-heading"
      className={`${panelClass} mb-4`}
    >
      <OverviewRetry query={query} subject="decisions">
        Open decisions
        {open.length === 0 ? null : (
          <span className="font-normal text-muted-foreground">
            {` ${open.length}${query.hasNextPage ? "+" : ""}`}
          </span>
        )}
      </OverviewRetry>
      {query.isPending ? (
        <Skeleton label="Loading decisions" variant="block" height={96} />
      ) : null}
      {query.data?.length === 0 && !query.isError ? (
        <p className="text-[13px] text-muted-foreground">No open decisions.</p>
      ) : null}
      {open.length === 0 ? null : (
        <>
          <ul className={`${panelFrameClass} @container mb-3 overflow-hidden`}>
            {open.slice(0, rowLimit).map((decision) => (
              <DecisionRow
                key={decision.id}
                decision={decision}
                showProject={false}
              />
            ))}
          </ul>
          <Link
            to="/decisions"
            search={{ project: projectKey }}
            className={`${textLinkClass} text-[13px]`}
          >
            View all open decisions
          </Link>
        </>
      )}
    </section>
  );
}
