import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { readThreadRoots } from "./threads.ts";

import type { RefObject } from "react";
import type { Conversation } from "./conversation.ts";
import type { ChannelRow } from "./channel-rows.ts";
import type { MessageRowsState } from "./use-message-rows.ts";

/** How many pages of older messages a search for one may load. */
const mostPages = 10;

/** The row of a message, or of the thread it is in; -1 when it is not held. */
function rowOf(
  { lines }: Conversation["view"],
  rows: readonly ChannelRow[],
  id: string,
) {
  const line = lines.find((held) => held.id === id);
  const root = line && readThreadRoots(lines).get(line);

  return rows.findIndex(
    (row) => row.type === "message" && row.line.id === (root ?? id),
  );
}

/**
 * Goes to the message that the address names, and loads older ones until it
 * is there. The address then drops it, so that it takes the focus only once.
 */
export function useWantedMessage(
  { chat, channel, view }: Conversation,
  list: RefObject<HTMLElement | null>,
  rows: readonly ChannelRow[],
  { virtualizer, focusedIndex, setFocused }: MessageRowsState,
) {
  const { message, details } = useSearch({ strict: false });
  const navigate = useNavigate();
  const pages = useRef(0);
  const [isMissing, setIsMissing] = useState(false);

  const { joined, lines, older } = view;
  const index = message === undefined ? -1 : rowOf(view, rows, message);

  useEffect(() => {
    if (message === undefined) return;

    const finish = (found: boolean) => {
      pages.current = 0;
      setIsMissing(!found);
      void navigate({
        to: ".",
        search: (previous) => ({ ...previous, message: undefined }),
        replace: true,
        resetScroll: false,
      });
    };

    if (index !== -1 && index !== focusedIndex) {
      // Has the row drawn, however far away it is.
      setFocused(rows[index]?.key ?? null);
    } else if (index !== -1) {
      virtualizer.scrollToIndex(index, { align: "center" });

      // An open thread shows the message itself, and has the focus.
      if (details !== "thread")
        list.current
          ?.querySelector<HTMLElement>(`[data-index="${index}"] article`)
          ?.focus({ preventScroll: true });

      finish(true);
    } else if (details === "thread" && lines.some(({ id }) => id === message)) {
      // A reply to a message further back, which its open thread shows.
      finish(true);
    } else if (
      older === "none" ||
      (older === "failed" && pages.current > 0) ||
      (older === "available" && pages.current === mostPages)
    )
      finish(false);
    else if (older !== "loading" && joined) {
      pages.current += 1;
      chat.loadOlder(channel.name);
    }
  }, [
    message,
    details,
    index,
    focusedIndex,
    joined,
    lines,
    older,
    rows,
    chat,
    channel,
    list,
    navigate,
    setFocused,
    virtualizer,
  ]);

  return {
    isWanted: message !== undefined,
    isMissing,
    dismiss: () => {
      setIsMissing(false);
    },
  };
}
