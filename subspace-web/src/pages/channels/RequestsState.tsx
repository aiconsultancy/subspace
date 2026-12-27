import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import type { FleetStatuses } from "@/integrations/channels/queries.ts";

/** What is missing or out of date in the fleets' requests; nothing when all were read. */
export function RequestsState({
  reads,
}: {
  readonly reads: readonly FleetStatuses[];
}) {
  const unread = reads.filter(({ items }) => items === undefined);
  const refused = unread.find(({ error }) => error !== null);

  return (
    <>
      <RefreshNotice
        failed={reads.some(
          ({ items, error }) => items !== undefined && error !== null,
        )}
      />
      {refused?.error ? (
        <ProblemState
          level={3}
          error={toApiError(refused.error)}
          what="requests"
          onRetry={() => {
            void refused.refetch();
          }}
        />
      ) : null}
      {unread.length > 0 && refused === undefined ? (
        <Skeleton variant="rows" label="Loading requests" />
      ) : null}
    </>
  );
}
