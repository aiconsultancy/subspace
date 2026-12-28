import { useLocation } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef } from "react";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";

/**
 * What a reader does to move on. Scrolling alone can be the page's doing, and
 * a screen reader can click without the rest.
 */
const moves = [
  "wheel",
  "touchmove",
  "pointerdown",
  "keydown",
  "click",
] as const;

/**
 * Scrolls to the part the address links to, and again as the issue's sections
 * grow, until the reader moves on. Once every part has been answered, as on
 * the way back to the issue, it scrolls on arrival only, so that the router
 * can restore the reader's place. Put the ref on the last of the sections.
 */
export function useLinkedScroll(target: string, issueId: string) {
  const { queryClient } = useServices();
  const section = useRef<HTMLDivElement>(null);
  const linked = useLocation({ select: ({ hash }) => hash === target });

  const isUnanswered = useEffectEvent(
    () =>
      queryClient.isFetching({
        queryKey: issueKeys.detail(issueId),
        predicate: (query) => !query.isFetched(),
      }) > 0,
  );

  useEffect(() => {
    if (!linked) return;

    const align = () => {
      // Read each time: the Add row and Evidence take turns with the ID.
      const part = document.querySelector(`[id="${target}"]`);

      if (part && "scrollIntoView" in part) part.scrollIntoView();
    };

    align();

    const sections = section.current?.parentElement;

    if (!sections || !("ResizeObserver" in globalThis)) return;

    const reader = new AbortController();
    let following = false;

    const stop = () => {
      observer.disconnect();
      reader.abort();
    };

    // The first call comes when every part has started its read.
    const observer = new ResizeObserver(() => {
      following ||= isUnanswered();

      if (following) align();
      else stop();
    });

    observer.observe(sections);

    for (const move of moves)
      document.addEventListener(move, stop, {
        capture: true,
        signal: reader.signal,
      });

    return stop;
  }, [linked, target]);

  return section;
}
