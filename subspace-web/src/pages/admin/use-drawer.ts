import { useRef, useState } from "react";

import type { RefObject } from "react";

/** A drawer's subject, kept while it slides closed; `key` starts it afresh. */
export interface DrawerFor<T> {
  readonly person: T;
  readonly open: boolean;
  readonly key: number;
}

/**
 * A drawer for one person at a time. The shared drawer gives focus back to
 * the control that opened it; `hide` can name something else to focus
 * instead, such as the notice a change left, and `handleClosed` (its
 * `onCloseAutoFocus`) moves focus there.
 */
export function useDrawer<T>() {
  const [state, setState] = useState<DrawerFor<T> | null>(null);
  const next = useRef<RefObject<HTMLElement | null> | null>(null);

  return {
    state,
    show: (person: T) => {
      next.current = null;
      setState({ person, open: true, key: Date.now() });
    },
    hide: (focus: RefObject<HTMLElement | null> | null = null) => {
      next.current = focus;
      setState((current) =>
        current === null ? current : { ...current, open: false },
      );
    },
    handleClosed: (event: Event) => {
      const element = next.current?.current ?? null;

      next.current = null;

      if (element === null || !element.isConnected) return;

      event.preventDefault();
      element.focus();
    },
  };
}
