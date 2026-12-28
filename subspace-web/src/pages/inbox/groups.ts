import { notificationRecord } from "./notification-link.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";

export interface InboxGroup {
  /** The issue, decision or document that every item is about. */
  readonly key: string;
  readonly newest: NotificationItem;
  readonly earlier: readonly NotificationItem[];
}

/** The rows by what they are about, each group at its newest row's place. */
export function groupByRecord(rows: readonly NotificationItem[]) {
  const groups = new Map<
    string,
    { newest: NotificationItem; earlier: NotificationItem[] }
  >();

  for (const item of rows) {
    const { kind, id } = notificationRecord(item);
    const key = `${kind}/${id}`;
    const group = groups.get(key);

    if (group) group.earlier.push(item);
    else groups.set(key, { newest: item, earlier: [] });
  }

  return Array.from(groups, ([key, group]): InboxGroup => ({ key, ...group }));
}
