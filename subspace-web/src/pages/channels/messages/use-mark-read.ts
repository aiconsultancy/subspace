import { useRef } from "react";

import { isTabShown, useScreenCheck } from "./use-screen-check.ts";

import type { RefObject } from "react";
import type { Conversation } from "./conversation.ts";

export interface MarkReadOptions {
  /** The list is at its end. */
  readonly atNewest: boolean;
  /**
   * There are unread messages that the person did not see arrive. `isHere`
   * tells that they are looking at the list, further up.
   */
  readonly onUnseen: (isHere: boolean) => void;
}

/**
 * Marks a channel as read while the person sees its newest message: the list
 * is at its end, on screen and not covered, and the chat is connected.
 */
export function useMarkRead(
  { chat, channel, view }: Conversation,
  list: RefObject<HTMLElement | null>,
  { atNewest, onUnseen }: MarkReadOptions,
) {
  /** Whether they saw the newest message until now, and so all that came. */
  const wasReading = useRef(false);

  useScreenCheck(() => {
    // A panel over the channel makes the whole channel invisible.
    const isShown =
      isTabShown() &&
      list.current !== null &&
      getComputedStyle(list.current).visibility === "visible";

    if (!wasReading.current && view.unread > 0) onUnseen(isShown && !atNewest);

    wasReading.current = isShown && atNewest && chat.markRead(channel.name);
  });
}
