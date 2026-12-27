import { Link } from "@tanstack/react-router";

import {
  panelClass,
  panelFrameClass,
  textLinkClass,
} from "@/components/patterns/classes.ts";
import { useOpenDecisions } from "@/integrations/decisions/queries.ts";
import { DecisionRow } from "@/pages/decisions/components/DecisionRow.tsx";

import { OverviewRetry } from "./OverviewRetry.tsx";

const rowLimit = 5;

export interface DecisionsPanelProps {
  readonly projectKey: string;
}

/**
 * The project's open decisions, newest first, with a link to all of them.
 * Like the trackers, it shows only when there are some or a read failed.
 */
export function DecisionsPanel({ projectKey }: DecisionsPanelProps) {
  const query = useOpenDecisions(projectKey);
  const open = query.data ?? [];

  if (open.length === 0 && query.errorUpdatedAt === 0) return null;

  return (
    <section
      aria-labelledby="decisions-heading"
      className={`${panelClass} mb-4`}
    >
      <OverviewRetry query={query} subject="decisions">
        Open decisions
        {query.data === undefined ? null : (
          <span className="font-normal text-muted-foreground">
            {` ${open.length}${query.hasNextPage ? "+" : ""}`}
          </span>
        )}
      </OverviewRetry>
      {open.length === 0 ? null : (
        <ul className={`${panelFrameClass} mb-3 overflow-hidden`}>
          {open.slice(0, rowLimit).map((decision) => (
            <DecisionRow
              key={decision.id}
              decision={decision}
              showProject={false}
            />
          ))}
        </ul>
      )}
      <Link
        to="/decisions"
        search={{ project: projectKey }}
        className={`${textLinkClass} text-[13px]`}
      >
        View all open decisions
      </Link>
    </section>
  );
}
