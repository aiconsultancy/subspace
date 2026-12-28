import { placeKey } from "@/integrations/chat/chat-place.ts";
import { lineKey } from "@/lib/irc/model.ts";

import { CommsMessageRow } from "./CommsMessageRow.tsx";
import { RequestRow } from "./RequestRow.tsx";
import { compareRequests } from "./requests.ts";

import type { FleetRequest } from "./use-channels.ts";
import type { FleetMessage } from "./use-comms.ts";

export interface CommsRowsProps {
  readonly requests: readonly FleetRequest[];
  /** Newest first. */
  readonly messages: readonly FleetMessage[];
}

/** What waits for an answer, urgent first, and then what was said to the person. */
export function CommsRows({ requests, messages }: CommsRowsProps) {
  const rows = requests.toSorted((left, right) =>
    compareRequests(left.request, right.request),
  );

  return (
    <>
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
      <ul aria-label="Mentions and replies">
        {messages.map((message) => (
          <CommsMessageRow
            key={`${placeKey(message)} ${lineKey(message.line)}`}
            message={message}
          />
        ))}
      </ul>
    </>
  );
}
