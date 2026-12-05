import { panelFrameClass } from "@/components/patterns/classes.ts";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { useDailyUpdatesSection } from "@/pages/projects/use-daily-updates.ts";

import { DailyUpdateEntry } from "./DailyUpdateEntry.tsx";
import { UpdatesLoadFailed } from "./UpdatesLoadFailed.tsx";

export interface DailyUpdatesProps {
  readonly initiativeId: string;
  readonly initiativeName: string;
}

/**
 * The Updates section of an initiative's page: the morning briefings of
 * the initiative's fleet, newest first and open, ten at a time with "Show
 * older updates". Hidden when the person may not read them. Reads again
 * from the start when access changes; a reconnection refreshes what is
 * shown in place (the page asks for that).
 */
export function DailyUpdates({
  initiativeId,
  initiativeName,
}: DailyUpdatesProps) {
  const { query, updates, hidden, showOlder, summaryRef } =
    useDailyUpdatesSection(initiativeId);

  if (hidden) return null;

  const count = updates.length;
  const loadingMore = query.isFetchingNextPage;

  return (
    <section
      aria-labelledby="updates-heading"
      className={`${panelFrameClass} mt-4 overflow-hidden`}
    >
      <div className="px-4 pt-4 pb-3 sm:px-6 sm:pt-6">
        <h2
          id="updates-heading"
          className="text-heading font-semibold text-strong"
        >
          Updates
        </h2>
        {count > 0 ? (
          <p className="mt-1 text-[13px] text-muted-foreground">
            Morning briefings from the Rear Admiral, newest first.
          </p>
        ) : null}
      </div>
      {query.isPending ? (
        <div className="px-4 pb-4 sm:px-6">
          <Skeleton label="Loading updates" />
        </div>
      ) : null}
      {query.data === undefined && query.error ? (
        <UpdatesLoadFailed
          error={toApiError(query.error)}
          onRetry={() => {
            void query.refetch();
          }}
        />
      ) : null}
      {query.data !== undefined && count === 0 ? (
        <div className="border-t border-line px-4 sm:px-6">
          <EmptyState level={3} heading="No updates yet">
            The Rear Admiral posts a briefing here each morning when the
            initiative has had activity. Days without activity have no update.
          </EmptyState>
        </div>
      ) : null}
      {count > 0 ? (
        <ul aria-labelledby="updates-heading">
          {updates.map((update, index) => (
            <DailyUpdateEntry
              key={update.reportDate}
              update={update}
              initiativeName={initiativeName}
              open={index === 0}
              summaryRef={summaryRef(index)}
            />
          ))}
        </ul>
      ) : null}
      {query.hasNextPage ? (
        <div className="border-t border-line px-4 py-3 sm:px-6">
          <Button
            size="sm"
            variant="outline"
            aria-disabled={loadingMore}
            className={loadingMore ? "cursor-progress" : undefined}
            onClick={() => {
              void showOlder();
            }}
          >
            {loadingMore ? "Loading…" : "Show older updates"}
          </Button>
          {query.isFetchNextPageError ? (
            <p role="alert" className="mt-2 text-[13px] text-danger">
              Older updates did not load. Try again.
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
