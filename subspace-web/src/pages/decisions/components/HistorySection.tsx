import { panelClass } from "@/pages/decisions/field-styles.ts";
import { DateText } from "@/components/patterns/DateText.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { describeRevision } from "@/pages/decisions/revisions.ts";

import type { DecisionRevision } from "@/integrations/decisions/types.ts";

export interface HistorySectionProps {
  readonly revisions: readonly DecisionRevision[] | undefined;
  readonly failed: boolean;
}

function body({ revisions, failed }: HistorySectionProps) {
  if (revisions === undefined && failed)
    return (
      <p className="text-[13px] text-muted-foreground">
        The history did not load.
      </p>
    );

  if (revisions === undefined)
    return <Skeleton variant="rows" count={2} label="Loading history" />;

  if (revisions.length === 0)
    return (
      <p className="text-[13px] text-muted-foreground">
        No revisions recorded.
      </p>
    );

  return (
    <ol reversed className="text-[13px]">
      {revisions.toReversed().map((revision) => (
        <li
          key={revision.id}
          className="grid grid-cols-[28px_minmax(0,1fr)] gap-x-2 border-t border-line py-2 first:border-t-0 first:pt-0"
        >
          <span className="text-muted-foreground tabular-nums">
            <span aria-hidden="true">{revision.number}</span>
            <span className="sr-only">{`Revision ${String(revision.number)}`}</span>
          </span>
          <span>
            <span className="font-semibold text-strong">
              {describeRevision(revision.changedFields)}
            </span>
            {` by ${revision.savedBy.displayName}`}
          </span>
          <span className="col-start-2 text-xs text-muted-foreground">
            <DateText value={revision.savedAt} format="datetime" />
          </span>
        </li>
      ))}
    </ol>
  );
}

/** "History": the decision's revisions, newest first. */
export function HistorySection(props: HistorySectionProps) {
  return (
    <section aria-labelledby="decision-history-h" className={panelClass}>
      <h3
        id="decision-history-h"
        className="mb-3 text-heading font-semibold text-strong"
      >
        History
      </h3>
      {body(props)}
    </section>
  );
}
