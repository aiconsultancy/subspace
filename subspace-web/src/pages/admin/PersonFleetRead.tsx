import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import type { UseQueryResult } from "@tanstack/react-query";

interface PersonFleetReadProps {
  readonly read: UseQueryResult;
  /** What is read, such as "list of fleets". */
  readonly what: string;
}

/** Says when a read in the panel is loading, failed or was not refreshed. */
export function PersonFleetRead({ read, what }: PersonFleetReadProps) {
  if (read.isPending) return <Skeleton count={1} label={`Loading ${what}`} />;

  if (read.data !== undefined) return <RefreshNotice failed={read.isError} />;

  return (
    <ProblemState
      error={toApiError(read.error)}
      what={what}
      level={3}
      onRetry={() => {
        void read.refetch();
      }}
    />
  );
}
