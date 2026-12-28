import { linkOptions } from "@tanstack/react-router";

import type { MouseEvent } from "react";
import type { NotificationItem } from "@/integrations/notifications/types.ts";

/** The one record that a notification is about. */
export function notificationRecord({
  documentId,
  decisionId,
  issueId,
  relatedEntityId,
}: NotificationItem) {
  if (documentId !== null) return { kind: "document", id: documentId } as const;

  if (decisionId !== null) return { kind: "decision", id: decisionId } as const;

  // The API always gives one of the three, which its types do not say.
  return { kind: "issue", id: issueId ?? relatedEntityId } as const;
}

/** Where a notification's record opens: a decision or an issue by its key, once that is known. */
export function notificationLink(item: NotificationItem, key?: string) {
  const { kind, id } = notificationRecord(item);
  const hash = item.commentId === null ? "" : `comment-${item.commentId}`;

  switch (kind) {
    case "document": {
      return linkOptions({
        to: "/documents/$reference",
        params: { reference: id },
        hash,
        // The page shows the comment and its passage, each in its own place.
        hashScrollIntoView: false,
      });
    }

    case "decision": {
      return linkOptions({
        to: "/decisions/$decisionId",
        params: { decisionId: key ?? id },
        hash,
      });
    }

    case "issue": {
      return linkOptions({
        to: "/issues/$issueKey",
        params: { issueKey: key ?? id },
        hash,
      });
    }
  }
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
