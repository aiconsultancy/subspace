import { useState } from "react";

import { messagesSince, newestTime } from "./channel-rows.ts";

import type { ChannelRow } from "./channel-rows.ts";

/** How many messages came since the reader was last at the newest one. */
export function useNewCount(rows: readonly ChannelRow[], atNewest: boolean) {
  const newest = newestTime(rows) ?? 0;
  const [seen, setSeen] = useState(newest);

  if (atNewest && seen !== newest) setSeen(newest);

  return atNewest ? 0 : messagesSince(rows, seen).length;
}
