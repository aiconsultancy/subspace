import { useRef, useState } from "react";

import type { RefObject } from "react";

/** A drawer's subject, kept while it slides closed; `key` starts it afresh. */
export interface DrawerFor<T> {
  readonly person: T;
  readonly open: boolean;
  readonly key: number;
}

/**
 * A drawer opened from a button that is not its trigger, so it cannot find
 * its way back alone: `show` notes the control that opened it, and
 * `handleClosed` (its `onCloseAutoFocus`) focuses that control again, or
 * what `hide` named instead, such as the notice a change left.
 */
export function useDrawer<T>() {
  const [state, setState] = useState<DrawerFor<T> | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const next = useRef<RefObject<HTMLElement | null> | null>(null);

  return {
    state,
    show: (person: T) => {
      const active = document.activeElement;

      opener.current = active instanceof HTMLElement ? active : null;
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
      const element = next.current?.current ?? opener.current;

      next.current = null;
      opener.current = null;

      if (element === null || !element.isConnected) return;

      event.preventDefault();
      element.focus();
    },
  };
}
