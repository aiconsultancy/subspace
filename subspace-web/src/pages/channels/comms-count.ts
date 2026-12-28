import { requestCount } from "./requests.ts";

import type { FleetMessage } from "./use-comms.ts";

/** What waits for the person: open requests, and messages they have not read. */
export interface CommsCount {
  readonly requests: number;
  readonly messages: number;
  readonly total: number;
}

/** The one count behind the menu, the list and Comms. */
export function countComms(
  requests: number,
  messages: readonly FleetMessage[],
): CommsCount {
  const unread = messages.filter((message) => message.unread).length;

  return { requests, messages: unread, total: requests + unread };
}

/** "1 message for you" or "3 messages for you". */
export function messageCount(count: number) {
  return `${count} ${count === 1 ? "message" : "messages"} for you`;
}

/** Such as "3 requests, 1 message for you", with only what there is. */
export function commsCountText({ requests, messages }: CommsCount) {
  return [
    requests > 0 ? requestCount(requests) : null,
    messages > 0 ? messageCount(messages) : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}
