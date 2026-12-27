import { useState } from "react";

import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { UnreadSpan } from "./channel-rows.ts";

/**
 * What was unread when the reader came, kept until they leave: reading marks
 * the channel as read at once, and what comes later they see arrive.
 */
export function useUnreadSpan({
  lines,
  readUntil,
}: Pick<ChannelView, "lines" | "readUntil">) {
  const [span, setSpan] = useState<UnreadSpan | null>(null);
  const until = lines.at(-1)?.time;

  if (span === null && until !== undefined)
    setSpan({ after: readUntil ?? until, until });

  return span;
}
