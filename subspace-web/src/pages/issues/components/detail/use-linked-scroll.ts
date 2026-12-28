import { useLocation } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef } from "react";

import { useLinkedDocumentsLoading } from "@/integrations/documents/links.ts";

/** What a reader does to move on. Scrolling alone can be the page's doing. */
const moves = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

/**
 * Scrolls to the part the address links to. While parts load, the page can be
 * too short to get there, so it scrolls again as each one arrives, unless the
 * reader has moved on.
 */
export function useLinkedScroll(
  id: string,
  issueId: string,
  evidenceLoading: boolean,
  filesLoading: boolean,
) {
  const documentsLoading = useLinkedDocumentsLoading(issueId);
  const movedOn = useRef(false);
  const linked = useLocation({ select: ({ hash }) => hash === id });

  const follow = useEffectEvent(() => {
    const target = document.querySelector(`[id="${id}"]`);

    if (linked && !movedOn.current && target && "scrollIntoView" in target)
      target.scrollIntoView();
  });

  useEffect(() => {
    if (!linked) return;

    const reader = new AbortController();
    const options = { capture: true, signal: reader.signal };

    const moveOn = () => {
      movedOn.current = true;
    };

    movedOn.current = false;
    follow();

    for (const move of moves) document.addEventListener(move, moveOn, options);

    return () => {
      reader.abort();
    };
  }, [linked]);

  useEffect(() => {
    if (!evidenceLoading) follow();
  }, [evidenceLoading]);

  useEffect(() => {
    if (!filesLoading) follow();
  }, [filesLoading]);

  useEffect(() => {
    if (!documentsLoading) follow();
  }, [documentsLoading]);
}
