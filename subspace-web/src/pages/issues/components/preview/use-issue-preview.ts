import { useHoverCardTrigger } from "@/components/content/use-hover-card-trigger.ts";

import { PREVIEW_ID, issuePreviews } from "./preview-store.ts";

/**
 * A card or row as an issue preview trigger (see `useHoverCardTrigger`):
 * `mode` is how its preview is open, or null, and `describedBy` goes on
 * its link.
 */
export function useIssuePreview(owner: string) {
  const { mode, anchor, triggerRef } = useHoverCardTrigger(
    issuePreviews,
    owner,
  );

  // Previews never open as a sheet.
  const open = mode === "focus" || mode === "hover" ? mode : null;

  return {
    mode: open,
    anchor,
    triggerRef,
    describedBy: open === null ? undefined : PREVIEW_ID,
  };
}
