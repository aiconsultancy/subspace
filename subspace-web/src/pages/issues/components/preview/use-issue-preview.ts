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
    PREVIEW_ID,
  );

  return {
    mode,
    anchor,
    triggerRef,
    describedBy: mode === null ? undefined : PREVIEW_ID,
  };
}
