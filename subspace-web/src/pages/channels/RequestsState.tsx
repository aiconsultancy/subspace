import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { canRetry } from "@/lib/api/messages.ts";

import type { FleetStatuses } from "@/integrations/channels/queries.ts";

/** What is missing or out of date in the fleets' requests; nothing when all were read. */
export function RequestsState({
  reads,
}: {
  readonly reads: readonly FleetStatuses[];
}) {
  const unread = reads.filter(({ items }) => items === undefined);
  const refused = unread.filter(({ error }) => error !== null);
  const failures = refused.map(({ error }) => toApiError(error));

  // The API has no statuses for a person who sees none of a fleet's projects.
  // That must not hide a failure that another try can settle.
  const failure = failures.find((error) => canRetry(error)) ?? failures[0];

  return (
    <>
      <RefreshNotice
        failed={reads.some(
          ({ items, error }) => items !== undefined && error !== null,
        )}
      />
      {failure === undefined ? null : (
        <ProblemState
          level={3}
          error={failure}
          what="list of requests"
          onRetry={() => {
            for (const { refetch } of refused) void refetch();
          }}
        />
      )}
      {unread.length > 0 && refused.length === 0 ? (
        <Skeleton variant="rows" label="Loading requests" />
      ) : null}
    </>
  );
}
