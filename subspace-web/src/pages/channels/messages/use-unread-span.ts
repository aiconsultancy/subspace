import { useState } from "react";

import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { UnreadSpan } from "./channel-rows.ts";

/**
 * What was unread when the reader came to the channel, or last came back to
 * it. It is kept while they read, which marks the channel as read at once.
 */
export function useUnreadSpan({
  lines,
  readUntil,
}: Pick<ChannelView, "lines" | "readUntil">) {
  const [span, setSpan] = useState<UnreadSpan | null>(null);
  const until = lines.at(-1)?.time;

  if (span === null && until !== undefined)
    setSpan({ after: readUntil ?? until, until });

  /** Has the span hold all that is unread now. */
  const renew = () => {
    if (span === null || until === undefined) return;

    const after = readUntil ?? span.after;

    if (after !== span.after || until !== span.until) setSpan({ after, until });
  };

  return { span, renew };
}
