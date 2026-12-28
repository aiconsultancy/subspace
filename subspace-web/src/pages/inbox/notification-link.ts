import { linkOptions } from "@tanstack/react-router";

import type { MouseEvent } from "react";
import type { NotificationItem } from "@/integrations/notifications/types.ts";

/** What a notification is about, by the record's key or ID; null for a document, whose page shows no comments. */
export function notificationLink(item: NotificationItem, key?: string) {
  const { commentId, decisionId, issueId } = item;
  const hash = commentId === null ? "" : `comment-${commentId}`;

  if (decisionId !== null)
    return linkOptions({
      to: "/decisions/$decisionId",
      params: { decisionId: key ?? decisionId },
      hash,
    });

  if (issueId !== null)
    return linkOptions({
      to: "/issues/$issueKey",
      params: { issueKey: key ?? issueId },
      hash,
    });

  return null;
}

/**
 * The link's handlers. A plain click waits for `open`; the browser opens a
 * new tab itself, and keeps Alt for its own use.
 */
export function openOnClick(open: (newTab: boolean) => void, busy: boolean) {
  return {
    handleClick: (event: MouseEvent) => {
      if (event.altKey) return;

      const elsewhere = event.metaKey || event.ctrlKey || event.shiftKey;

      if (!elsewhere || busy) event.preventDefault();

      if (!busy) open(elsewhere);
    },
    handleAuxClick: (event: MouseEvent) => {
      if (event.button === 1 && !busy) open(true);
    },
  };
}
