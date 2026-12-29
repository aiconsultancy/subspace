import { useEffect, useLayoutEffect, useRef } from "react";

import { detailsToggleId } from "@/pages/channels/channel-focus.ts";

import type { RefObject } from "react";

/**
 * Moves the focus into the panel each time something outside it opens
 * `shown`, and back to what opened it when the panel closes.
 */
export function usePanelFocus(
  panel: RefObject<HTMLElement | null>,
  shown: string,
) {
  const opener = useRef<Element | null>(null);
  const last = useRef<string | null>(null);

  useLayoutEffect(() => {
    const { activeElement } = document;
    const isOpened = last.current !== shown;

    last.current = shown;

    if (!isOpened || panel.current?.contains(activeElement)) return;

    opener.current = activeElement;
    panel.current?.focus({ preventScroll: true });
  }, [panel, shown]);

  useEffect(
    () => () => {
      // The focus was elsewhere, and stays there.
      if (document.activeElement !== document.body) return;

      const { current } = opener;

      const next =
        current instanceof HTMLElement &&
        current.isConnected &&
        current !== document.body
          ? current
          : document.querySelector<HTMLElement>(`#${detailsToggleId}`);

      next?.focus();
    },
    [],
  );
}
