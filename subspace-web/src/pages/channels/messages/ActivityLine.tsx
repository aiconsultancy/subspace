import { useNow } from "@/lib/hooks/use-now.ts";

import { describeActivity } from "./activity.ts";

import type { Conversation } from "./conversation.ts";

export interface ActivityLineProps {
  readonly conversation: Conversation;
}

/**
 * Which officers work on what was asked in this channel, and who is typing.
 * It changes too often to be read out, so it is no live region.
 */
export function ActivityLine({ conversation }: ActivityLineProps) {
  const { requests } = conversation.view;

  // Nothing here counts the time, so only a report going out of date matters.
  const ages = [...requests.values()].some(({ officers }) =>
    officers.some(({ active, staleFrom }) => active && staleFrom !== null),
  );

  const now = useNow(ages);

  return (
    <p className="min-w-0 wrap-anywhere">
      {describeActivity(conversation, now)}
    </p>
  );
}
