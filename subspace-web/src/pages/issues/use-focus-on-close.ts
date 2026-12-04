import { useEffect, useRef } from "react";

/**
 * Puts focus back on the control that opened a drawer once it closes. The
 * drawer focuses its first field before its own focus trap starts, so the
 * trap can't tell where focus came from.
 */
export function useFocusOnClose<Element extends HTMLElement>(open: boolean) {
  const control = useRef<Element>(null);
  const wasOpen = useRef(open);

  useEffect(() => {
    if (wasOpen.current && !open) control.current?.focus();

    wasOpen.current = open;
  }, [open]);

  return control;
}
