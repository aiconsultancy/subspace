import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

/** Pending or unavailable Channels reads, in the space reserved for the list. */
export function ChannelLoadState({
  failure,
  onRetry,
}: {
  readonly failure: Error | null;
  readonly onRetry: () => void;
}) {
  return (
    <div className="p-4 sm:p-6">
      {failure === null ? (
        <Skeleton variant="rows" count={6} label="Loading channels" />
      ) : (
        <ProblemState
          error={toApiError(failure)}
          what="channel list"
          onRetry={onRetry}
        />
      )}
    </div>
  );
}
