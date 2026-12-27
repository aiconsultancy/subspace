import { useEffect, useEffectEvent } from "react";

/**
 * Calls `note` whenever what is on screen may have changed: after a render,
 * and when the tab is shown or the window changes size. Never while the tab
 * is hidden, so `note` has to do nothing when there is nothing new.
 */
export function useWhileShown(note: () => void) {
  const check = useEffectEvent(() => {
    if (document.visibilityState === "visible") note();
  });

  useEffect(() => {
    check();
  });

  useEffect(() => {
    const recheck = () => {
      check();
    };

    document.addEventListener("visibilitychange", recheck);
    globalThis.addEventListener("resize", recheck);

    return () => {
      document.removeEventListener("visibilitychange", recheck);
      globalThis.removeEventListener("resize", recheck);
    };
  }, []);
}
