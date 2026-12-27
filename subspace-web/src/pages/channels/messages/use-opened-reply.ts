import { useLayoutEffect, useRef } from "react";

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

    const reply = [...(region.current?.querySelectorAll("li") ?? [])]
      .find(({ dataset }) => dataset["message"] === opened)
      ?.querySelector("article");

    if (reply === null || reply === undefined) return;

    hasGone.current = true;
    goTo(reply);
  });
}
