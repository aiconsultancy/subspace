import { useRouter } from "@tanstack/react-router";
import { useRef } from "react";

import { modalOpen } from "@/lib/modal-open.ts";

/**
 * Keeps a second Enter, or a held one, from the page behind search until the
 * drawer that an action opens is there. Any other key or a click ends that.
 */
function holdEnter() {
  const holding = new AbortController();
  const options = { capture: true, signal: holding.signal };

  const handle = (event: Event) => {
    if (
      event instanceof KeyboardEvent &&
      event.key === "Enter" &&
      (event.repeat || !modalOpen())
    ) {
      event.preventDefault();
      event.stopPropagation();
    } else holding.abort();
  };

  globalThis.addEventListener("keydown", handle, options);
  globalThis.addEventListener("pointerdown", handle, options);

  return holding;
}

/**
 * Runs an action once search has closed and given focus back, as its drawer
 * returns focus to what has it by then.
 */
export function useAfterClose(restoreFocus: (event: Event) => void) {
  const router = useRouter();
  const action = useRef<() => Promise<void>>(undefined);

  return {
    runAfterClose: (next: () => Promise<void>) => {
      const holding = holdEnter();

      action.current = async () => {
        await next();

        if (holding.signal.aborted) return;

        // The drawer does not come once the person has gone to another page.
        // Going where the action itself leads does not count.
        const stop = router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
          if (pathChanged) holding.abort();
        });

        holding.signal.addEventListener("abort", stop);
      };
    },
    handleCloseAutoFocus: (event: Event) => {
      restoreFocus(event);
      void action.current?.();
    },
  };
}
