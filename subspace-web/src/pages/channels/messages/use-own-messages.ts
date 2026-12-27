import { useEffect, useRef } from "react";

import { newestTime } from "./channel-rows.ts";

import type { ChannelRow } from "./channel-rows.ts";

const isOwn = (row: ChannelRow) => row.type === "message" && row.line.own;

/** Calls `onSent` when the reader has said something new in the channel. */
export function useOwnMessages(
  rows: readonly ChannelRow[],
  onSent: () => void,
) {
  const newest = newestTime(rows);
  const sent = newestTime(rows.filter((row) => isOwn(row)));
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
