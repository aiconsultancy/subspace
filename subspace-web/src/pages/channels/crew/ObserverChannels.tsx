import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { ChannelLoadState } from "@/pages/channels/ChannelLoadState.tsx";
import { NoAccessPage } from "@/pages/shell/NoAccessPage.tsx";

import { ObservedCrewList } from "./ObservedCrewList.tsx";

import type { Fleet } from "@/integrations/fleets/types.ts";

/** An observer-only Channels index; the guarded chat outlets never mount. */
export function ObserverChannels({
  atList,
  pending,
  fleets,
  scoped,
  initiative,
  failure,
  onRetry,
}: {
  readonly atList: boolean;
  readonly pending: boolean;
  readonly fleets: readonly Fleet[];
  readonly scoped: readonly Fleet[];
  readonly initiative: string | undefined;
  readonly failure: Error | null;
  readonly onRetry: () => void;
}) {
  if (!atList || (!pending && fleets.length === 0))
    return (
      <NoAccessPage title="Channels">
        Only a fleet’s admirals and administrators see its channels. A fleet
        administrator gives this access.
      </NoAccessPage>
    );

  return (
    <>
      <PageHeader
        title="Channels"
        description={initiative ?? "All fleets"}
        width="fill"
      />
      {failure ? (
        <ChannelLoadState failure={failure} onRetry={onRetry} />
      ) : (
        <nav
          aria-label="Channels"
          className="min-h-0 w-full max-w-sm overflow-y-auto p-3"
        >
          {pending ? (
            <Skeleton variant="rows" count={4} label="Loading crew diffs" />
          ) : null}
          {!pending && scoped.length === 0 ? (
            <p className="p-2 text-sm text-muted-foreground">
              No crew checkouts in this initiative.
            </p>
          ) : null}
          <ObservedCrewList fleets={scoped} />
        </nav>
      )}
    </>
  );
}
