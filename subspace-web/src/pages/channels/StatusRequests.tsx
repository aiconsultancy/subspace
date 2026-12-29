import { RequestLink } from "./RequestLink.tsx";
import { answeredInChannel } from "./requests.ts";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

/** A pull request can need either review or merge, even with the same title. */
function subject(request: ChannelRequest) {
  if (answeredInChannel(request)) return "In channel";

  if (request.kind === "review") return `Review · ${request.reference}`;

  if (request.kind === "merge") return `Merge · ${request.reference}`;

  return request.reference;
}

export interface StatusRequestsProps {
  readonly requests: readonly ChannelRequest[];
}

/** Show every open request in priority order, including on Starbase. */
export function StatusRequests({ requests }: StatusRequestsProps) {
  if (requests.length === 0) return null;

  return (
    <section>
      <h4 className="font-semibold text-primary">
        Waiting on you · {requests.length}
      </h4>
      <ul className="divide-y divide-line">
        {requests.map((request) => (
          <li
            key={request.id}
            className="flex flex-col gap-2 py-2.5 last:pb-0 md:flex-row md:items-center md:gap-4"
          >
            <p className="min-w-0 flex-1 break-words">
              {request.urgent ? (
                <strong className="font-semibold text-primary">
                  Urgent ·{" "}
                </strong>
              ) : null}
              <span className="font-medium text-strong">{request.title}</span>{" "}
              <span className="text-[13px] text-muted-foreground">
                {subject(request)}
              </span>
            </p>
            <RequestLink request={request} />
          </li>
        ))}
      </ul>
    </section>
  );
}
