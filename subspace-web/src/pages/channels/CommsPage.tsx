import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { ChannelHeading } from "./ChannelHeading.tsx";
import { RequestRow } from "./RequestRow.tsx";
import { compareRequests, openRequests } from "./requests.ts";
import { useChannels } from "./use-channels.ts";

/** Every request that needs the person, across the listed fleets. */
export function CommsPage() {
  const { listed = [], statuses } = useChannels();
  const reads = listed.flatMap(({ id }) => statuses.get(id) ?? []);
  const unread = reads.filter(({ items }) => items === undefined);
  const refused = unread.find(({ error }) => error !== null);

  const rows = listed
    .flatMap((fleet) =>
      openRequests(statuses.get(fleet.id)?.items ?? []).map((request) => ({
        fleet,
        request,
      })),
    )
    .toSorted((left, right) => compareRequests(left.request, right.request));

  return (
    <>
      <ChannelHeading name="Comms" />
      <div className="min-h-0 flex-1 overflow-y-auto border-t border-line">
        <div className="px-4 empty:hidden md:px-5">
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
          {unread.length === 0 && rows.length === 0 ? (
            <p className="py-8 text-muted-foreground">Nothing here.</p>
          ) : null}
        </div>
        <ul aria-label="Requests">
          {rows.map(({ fleet, request }) => (
            <RequestRow
              key={`${fleet.id}:${request.id}`}
              fleet={fleet}
              request={request}
            />
          ))}
        </ul>
      </div>
    </>
  );
}
