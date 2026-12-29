import { useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";

import { useOnAccessChange } from "@/integrations/live/hooks.ts";

/** Runs when the person goes to another page or their access changes. */
export function useOnLeave(leave: () => void) {
  const router = useRouter();
  const handleLeave = useEffectEvent(leave);

  useOnAccessChange(leave);

  useEffect(
    () =>
      router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
        if (pathChanged) handleLeave();
      }),
    [router],
  );
}
