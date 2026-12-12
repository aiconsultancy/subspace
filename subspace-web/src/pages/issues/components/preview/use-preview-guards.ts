import { useEffect } from "react";

import { useOnNavigate } from "@/components/content/use-on-navigate.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";

import {
  cancelPendingPreview,
  closePreview,
  previewActive,
} from "./preview-store.ts";

/**
 * The page-wide rules of the issue preview, used once by the page that
 * shows previews: Escape closes it (or stops one still waiting), scrolling
 * and resizing stop a waiting one, and navigation, an access change or
 * leaving the page close it.
 */
export function usePreviewGuards() {
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || !previewActive()) return;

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
      closePreview();
    };
  }, []);

  useOnNavigate(true, () => {
    closePreview();
  });

  useOnAccessChange(() => {
    closePreview();
  });
}
