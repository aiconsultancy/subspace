import { useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";

/**
 * Calls `listener` when the app starts to navigate, while `active`. Works
 * outside a router too (then it never fires), so content components can
 * render in tests without one.
 */
export function useOnNavigate(active: boolean, listener: () => void) {
  // Null outside a router.
  const router = useRouter({ warn: false }) as ReturnType<
    typeof useRouter
  > | null;

  const onNavigate = useEffectEvent(listener);

  useEffect(() => {
    if (!active || router === null) return;

    return router.subscribe("onBeforeNavigate", () => {
      onNavigate();
    });
  }, [active, router]);
}
