import { useEffect, useRef } from "react";

import type { ChatLine } from "@/lib/irc/model.ts";

/** Calls `onSent` when the reader has said something new in the channel. */
export function useOwnMessages(
  messages: readonly ChatLine[],
  onSent: () => void,
) {
  const newest = messages.at(-1)?.time ?? null;
  const sent = messages.findLast(({ own }) => own)?.time ?? null;
  const seen = useRef(newest);

  useEffect(() => {
    if (
      sent !== null &&
      seen.current !== null &&
      sent > seen.current &&
      // Writing takes the focus, so without it they wrote on another device.
      document.hasFocus()
    )
      onSent();

    seen.current = newest;
  }, [newest, sent, onSent]);
}
