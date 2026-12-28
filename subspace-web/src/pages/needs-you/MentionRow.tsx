import { useChangeReadState } from "@/integrations/notifications/mutations.ts";
import { openOnClick } from "@/pages/inbox/notification-link.ts";
import { useNotificationKey } from "@/pages/inbox/notification-record.ts";
import { useOpenNotification } from "@/pages/inbox/use-open-notification.ts";

import { NeedRow } from "./NeedRow.tsx";
import { mentionNeed } from "./needs.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";

/** A mention, with its record's key. It opens as in the Inbox, which marks it as read. */
export function MentionRow({
  item,
  claimTab,
}: {
  readonly item: NotificationItem;
  /** Asks for this tab, and tells later whether the mention still has it. */
  readonly claimTab: () => () => boolean;
}) {
  const key = useNotificationKey(item);
  const opening = useOpenNotification(useChangeReadState());

  // Never held back while it opens: a second click on it is then the last one.
  const clicks = openOnClick((newTab) => {
    opening.open(item, newTab, newTab ? undefined : claimTab());
  }, false);

  return (
    <NeedRow
      need={mentionNeed(item, key)}
      // A document's mention is read in the Inbox, where its row leads.
      clicks={(item.decisionId ?? item.issueId) ? clicks : undefined}
      busy={opening.isPending}
      problem={opening.problem}
    />
  );
}
