import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { NoStatus } from "./NoStatus.tsx";
import { StatusHistory } from "./StatusHistory.tsx";
import { StatusSheet } from "./StatusSheet.tsx";

import type { Channel, FleetChannels } from "./channels.ts";

export interface StatusTabProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  readonly tab: "history" | "status";
}

/** A channel's status or its history, once the fleet's statuses are read. */
export function StatusTab({ fleet, channel, tab }: StatusTabProps) {
  const { statuses } = fleet;
  const { status } = channel;

  if (statuses?.items === undefined)
    return statuses?.error ? (
      <ProblemState
        level={3}
        error={toApiError(statuses.error)}
        what="status"
        onRetry={() => {
          void statuses.refetch();
        }}
      />
    ) : (
      <Skeleton count={5} label="Loading status…" />
    );

  if (status === undefined) return <NoStatus channel={channel} />;

  return tab === "history" ? (
    <StatusHistory
      fleetId={fleet.id}
      channel={channel}
      revision={status.current?.revision ?? null}
    />
  ) : (
    <div className="flex flex-col gap-5">
      <RefreshNotice failed={statuses.error !== null} />
      <StatusSheet
        fleet={fleet}
        channel={channel}
        status={status}
        read={statuses.error === null}
      />
    </div>
  );
}
