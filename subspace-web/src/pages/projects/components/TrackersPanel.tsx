import { panelClass } from "@/components/patterns/classes.ts";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import { OverviewRetry } from "./OverviewRetry.tsx";
import { TrackerCard } from "./TrackerCard.tsx";

import type { IssueSummary } from "@/integrations/issues/types.ts";
import type { OverviewQuery } from "./OverviewRetry.tsx";

export interface TrackersPanelProps {
  readonly projectName: string;
  readonly query: OverviewQuery<IssueSummary>;
}

/** Keep the section and focus target after a failed read, even when retry finds no trackers. */
export function TrackersPanel({ projectName, query }: TrackersPanelProps) {
  const shown = query.data ?? [];

  if (shown.length === 0 && query.errorUpdatedAt === 0) return null;

  return (
    <section
      aria-labelledby="trackers-heading"
      className={`${panelClass} mb-4`}
    >
      <OverviewRetry query={query} subject="trackers">
        Trackers
      </OverviewRetry>
      {query.isPending ? (
        <Skeleton label="Loading trackers" variant="block" height={96} />
      ) : null}
      {query.data?.length === 0 && !query.isError ? (
        <p className="text-[13px] text-muted-foreground">No trackers yet.</p>
      ) : null}
      {shown.length === 0 ? null : (
        <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,max(15rem,calc((100%_-_2.25rem)/4))),1fr))] gap-3">
          {shown.map((tracker) => (
            <li key={tracker.id} className="flex">
              <TrackerCard tracker={tracker} projectName={projectName} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
