import { useWhileShown } from "./use-while-shown.ts";

import type { RefObject } from "react";
import type { Conversation } from "./conversation.ts";

/**
 * Marks a channel as read while the person sees its newest message: the list
 * is at its end, on screen and not covered, and the chat is connected.
 */
export function useMarkRead(
  { chat, channel }: Conversation,
  list: RefObject<HTMLElement | null>,
  atNewest: boolean,
) {
  useWhileShown(() => {
    // A panel over the channel makes the whole channel invisible.
    if (
      atNewest &&
      list.current !== null &&
      getComputedStyle(list.current).visibility === "visible"
    )
      chat.markRead(channel.name);
  });
}
