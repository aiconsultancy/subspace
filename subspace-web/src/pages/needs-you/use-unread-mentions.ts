import { notificationKeys } from "@/integrations/notifications/keys.ts";
import { useInbox } from "@/integrations/notifications/queries.ts";

import { useReadRefused } from "./use-read-refused.ts";

import type { NotificationFilters } from "@/integrations/notifications/types.ts";

const mentions: NotificationFilters = { types: ["mentioned"] };

/** The person's unread mentions, and whether their inbox is closed to them. */
export function useUnreadMentions() {
  const list = useInbox(mentions, true);
  const closed = useReadRefused(notificationKeys.list(mentions, true), list);

  return { list, closed };
}
