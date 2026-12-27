import { useEffect } from "react";

import type { RefObject } from "react";
import type { Conversation } from "./conversation.ts";

/** Loads the page before once so few rows are left above those in view. */
const rowsLeft = 15;

/** Whether a list can be seen: it is on this screen, and no panel covers it. */
const isShown = (list: HTMLElement) =>
  list.clientHeight > 0 && getComputedStyle(list).visibility === "visible";

/**
 * Loads older messages as the reader comes to the first ones held. A page
 * that shows nothing new leaves them there, and so brings the next one.
 */
export function useOlderMessages(
  { chat, channel, view }: Conversation,
  list: RefObject<HTMLElement | null>,
  firstInView: number,
) {
  const { joined, older } = view;

  // On every change, since a list that was covered may be seen again.
  useEffect(() => {
    if (
      joined &&
      older === "available" &&
      firstInView < rowsLeft &&
      list.current !== null &&
      isShown(list.current)
    )
      chat.loadOlder(channel.name);
  });
}
