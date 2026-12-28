import { useEffect, useEffectEvent } from "react";

/**
 * Calls `check` whenever what the person sees may have changed: after a
 * render, and when the tab is shown or hidden or the window changes size. So
 * `check` has to do nothing when there is nothing new.
 */
export function useScreenCheck(check: () => void) {
  const recheck = useEffectEvent(check);

  useEffect(() => {
    recheck();
  });

  useEffect(() => {
    const onChange = () => {
      recheck();
    };

    document.addEventListener("visibilitychange", onChange);
    globalThis.addEventListener("resize", onChange);

    return () => {
      document.removeEventListener("visibilitychange", onChange);
      globalThis.removeEventListener("resize", onChange);
    };
  }, []);
}

/** Whether the tab is the one shown in its window. */
export const isTabShown = () => document.visibilityState === "visible";

/** Whether a list has a place on this screen, and no panel covers it. */
export const isListShown = (list: HTMLElement | null) =>
  list !== null &&
  list.clientHeight > 0 &&
  getComputedStyle(list).visibility === "visible";
