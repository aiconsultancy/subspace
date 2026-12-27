import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { canRetry } from "@/lib/api/messages.ts";

import { ChannelHeading } from "./ChannelHeading.tsx";
import { RequestRow } from "./RequestRow.tsx";
import { compareRequests } from "./requests.ts";
import { useChannels } from "./use-channels.ts";

/** Every request that needs the person, across the listed fleets. */
export function CommsPage() {
  const { listed = [], requests, statuses } = useChannels();
  const reads = listed.flatMap(({ id }) => statuses.get(id) ?? []);
  const unread = reads.filter(({ items }) => items === undefined);
  const refused = unread.filter(({ error }) => error !== null);
  const failures = refused.map(({ error }) => toApiError(error));

  // The API has no statuses for a person who sees none of a fleet's projects.
  // That must not hide a failure that another try can settle.
  const failure = failures.find((error) => canRetry(error)) ?? failures[0];

  const rows = requests.toSorted((left, right) =>
    compareRequests(left.request, right.request),
  );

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
          {unread.length === 0 && rows.length === 0 ? (
            <p className="py-8 text-muted-foreground">Nothing here.</p>
          ) : null}
        </div>
        <ul aria-label="Requests">
          {rows.map(({ fleet, channel, request }) => (
            <RequestRow
              key={`${fleet.id}:${request.id}`}
              fleetId={fleet.id}
              channel={channel}
              request={request}
            />
          ))}
        </ul>
      </div>
    </>
  );
}
