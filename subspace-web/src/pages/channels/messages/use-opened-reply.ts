import { useLayoutEffect, useRef } from "react";

import { findMessage } from "./find-message.ts";

import type { RefObject } from "react";

/**
 * Takes the reader, once, to the reply that a thread was opened at. It may
 * come later than the panel does.
 */
export function useOpenedReply(
  region: RefObject<HTMLElement | null>,
  opened: string,
  goTo: (reply: HTMLElement) => void,
) {
  const hasGone = useRef(false);

  // After every render, since the reply can be in any of them.
  useLayoutEffect(() => {
    if (hasGone.current) return;

    // A message with an ID has it as the key of its row.
    const reply = findMessage(region.current, opened);

    if (!reply) return;

    hasGone.current = true;
    goTo(reply);
  });
}
