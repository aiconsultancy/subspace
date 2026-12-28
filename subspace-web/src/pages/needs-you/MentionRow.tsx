import { openOnClick } from "@/pages/inbox/notification-link.ts";
import { useNotificationKey } from "@/pages/inbox/notification-record.ts";

import { NeedRow } from "./NeedRow.tsx";
import { mentionNeed } from "./needs.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";
import type { useOpenNotification } from "@/pages/inbox/use-open-notification.ts";

/** A mention, with its record's key. It opens as in the Inbox, which marks it as read. */
export function MentionRow({
  item,
  opening,
}: {
  readonly item: NotificationItem;
  readonly opening: ReturnType<typeof useOpenNotification>;
}) {
  const key = useNotificationKey(item);

  const clicks = openOnClick((newTab) => {
    opening.open(item, newTab);
  }, opening.isPending);

  return (
    <NeedRow
      need={mentionNeed(item, key)}
      // A document's mention is read in the Inbox, where its row leads.
      clicks={(item.decisionId ?? item.issueId) ? clicks : undefined}
    />
  );
}
