import { Link } from "@tanstack/react-router";

import { RefText } from "@/components/content";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";
import { DecisionDate } from "@/pages/decisions/components/DecisionDate.tsx";
import { listShowsNoPrimaryIssue } from "@/pages/decisions/lifecycle.ts";
import {
  linkedCount,
  proposerOf,
  responderOf,
} from "@/pages/decisions/wording.ts";

import type { Decision } from "@/integrations/decisions/types.ts";
import type { DecisionReturnSearch } from "@/pages/decisions/decision-return.ts";

export interface DecisionRowProps {
  readonly decision: Decision;
  readonly returnSearch?: DecisionReturnSearch | undefined;
  /** Show the project's name (no project filter, several projects). */
  readonly showProject: boolean;
}

/**
 * One row of the log: the ID (the row's link, stretched over the row), the
 * title with reference tiles, a meta line and the status. It goes by the
 * width of the list, its `@container`: a project's overview has less room
 * than the log.
 */
export function DecisionRow({
  decision,
  returnSearch,
  showProject,
}: DecisionRowProps) {
  const responder = responderOf(decision);

  return (
    <li className="relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-t border-line px-4 py-3 first:border-t-0 hover:bg-primary/5 has-[a[data-row-link]:focus-visible]:outline-2 has-[a[data-row-link]:focus-visible]:-outline-offset-2 has-[a[data-row-link]:focus-visible]:outline-solid has-[a[data-row-link]:focus-visible]:outline-ring @min-decision-row:grid-cols-[110px_minmax(0,1fr)_auto]">
      <Link
        to="/decisions/$decisionId"
        params={{ decisionId: decision.identifier }}
        search={returnSearch ?? {}}
        data-row-link=""
        aria-label={`${decision.identifier}: ${decision.title}`}
        className="self-start text-[13px] text-muted-foreground tabular-nums outline-none after:absolute after:inset-0 @min-decision-row:row-span-2 @min-decision-row:pt-px"
      >
        {decision.identifier}
      </Link>
      <span className="col-start-2 row-start-1 justify-self-end @min-decision-row:col-start-3 @min-decision-row:row-span-2">
        <StatusLozenge kind="decision" value={decision.status} />
      </span>
      <p className="col-span-2 leading-[1.35] font-semibold wrap-anywhere text-strong @min-decision-row:col-span-1 @min-decision-row:col-start-2 @min-decision-row:row-start-1 [&_a]:relative [&_a]:z-1">
        <RefText text={decision.title} />
      </p>
      <p className="col-span-2 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-muted-foreground @min-decision-row:col-span-1 @min-decision-row:col-start-2">
        <DecisionDate decision={decision} />
        <span>{proposerOf(decision)}</span>
        {responder === null ? null : (
          <span className="font-medium text-foreground wrap-anywhere">
            {responder}
          </span>
        )}
        {decision.issues.count > 0 ? (
          <span>{linkedCount(decision.issues.count)}</span>
        ) : null}
        {showProject ? <span>{decision.project.name}</span> : null}
        {listShowsNoPrimaryIssue(decision) ? (
          <StatusLozenge
            kind="decision"
            value="noPrimaryIssue"
            label="No primary issue"
            tone="warning"
          />
        ) : null}
      </p>
    </li>
  );
}
