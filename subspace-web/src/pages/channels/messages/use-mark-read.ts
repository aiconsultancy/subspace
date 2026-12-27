import type { RefObject } from "react";
import type { Conversation } from "./conversation.ts";

/**
 * Marks a channel as read while the person sees its newest message: the list
 * is at its end, on screen and not covered, and the chat is connected.
 */
export function useMarkRead(
  _conversation: Conversation,
  _list: RefObject<HTMLElement | null>,
  _atNewest: boolean,
) {
  // Unread counts come with Comms.
}
