import { useEffect } from "react";

import { useOnNavigate } from "@/components/content/use-on-navigate.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";

import { issuePreviews } from "./preview-store.ts";

function cancelPendingPreview() {
  issuePreviews.cancelPending();
}

function closePreview() {
  issuePreviews.close();
}

/**
 * Turns issue previews on for the page that mounts it, with their
 * page-wide rules: Escape closes one (or stops one still waiting),
 * scrolling and resizing stop a waiting one, and navigation, an access
 * change or leaving the page close it.
 */
export function usePreviewGuards() {
  useEffect(() => {
    const disable = issuePreviews.enable();

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || !issuePreviews.active()) return;

      // Consumed, so a drawer underneath does not close on the same press.
      event.stopPropagation();
      closePreview();
    }

    globalThis.addEventListener("keydown", onKeyDown, true);
    globalThis.addEventListener("scroll", cancelPendingPreview, true);
    globalThis.addEventListener("resize", cancelPendingPreview);

    return () => {
      globalThis.removeEventListener("keydown", onKeyDown, true);
      globalThis.removeEventListener("scroll", cancelPendingPreview, true);
      globalThis.removeEventListener("resize", cancelPendingPreview);
      disable();
    };
  }, []);

  useOnNavigate(true, closePreview);
  useOnAccessChange(closePreview);
}
