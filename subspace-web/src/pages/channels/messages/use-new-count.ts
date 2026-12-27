import { useState } from "react";

import { messagesSince } from "./channel-rows.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

/** How many messages came since the reader was last at the newest one. */
export function useNewCount(messages: readonly ChatLine[], atNewest: boolean) {
  const newest = messages.at(-1)?.time ?? 0;
  const [seen, setSeen] = useState(newest);

  if (atNewest && seen !== newest) setSeen(newest);

  return atNewest ? 0 : messagesSince(messages, seen).length;
}
