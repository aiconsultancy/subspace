import { useEffectEvent, useLayoutEffect, useRef } from "react";

/**
 * Runs `onLeave` when the element leaves the page while it has the focus,
 * so that something else can take it.
 */
export function useFocusLeaves<Kind extends HTMLElement>(onLeave: () => void) {
  const ref = useRef<Kind>(null);
  const leave = useEffectEvent(onLeave);

  useLayoutEffect(() => {
    const element = ref.current;

    // Runs just before the element goes, while it still has the focus.
    return () => {
      if (element?.contains(document.activeElement)) leave();
    };
  }, []);

  return ref;
}
