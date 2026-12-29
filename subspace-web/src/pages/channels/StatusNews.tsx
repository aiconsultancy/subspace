import { StatusAttention } from "./StatusAttention.tsx";
import { StatusHeadline } from "./StatusHeadline.tsx";
import { StatusOfficer } from "./StatusOfficer.tsx";
import { StatusText } from "./StatusText.tsx";

import type { ChannelStatus } from "@/integrations/channels/types.ts";
import type { Channel } from "./channels.ts";
import type { Coverage } from "./coverage.ts";

export interface StatusNewsProps {
  readonly channel: Channel;
  readonly status: Pick<ChannelStatus, "current" | "checkedAt" | "freshness">;
  readonly coverage: Coverage;
  readonly requestCount: number;
}

/** The officer's report, when it was checked and whether it is current. */
export function StatusNews({
  channel,
  status,
  coverage,
  requestCount,
}: StatusNewsProps) {
  const { current } = status;

  return (
    <>
      {current === null ? null : (
        <StatusOfficer
          briefing={current}
          channel={channel}
          checkedAt={status.checkedAt ?? undefined}
          unchanged={coverage === "current" || coverage === "unconfirmed"}
        />
      )}
      <div className="flex flex-col gap-3">
        <StatusAttention coverage={coverage} requests={requestCount} />
        <StatusHeadline
          text={current?.headline}
          initial={status.freshness === "empty"}
        />
        {current === null ? null : <StatusText text={current.body} />}
      </div>
    </>
  );
}
