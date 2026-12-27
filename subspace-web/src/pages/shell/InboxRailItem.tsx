import { useActivityRefresh } from "@/integrations/live/activity.ts";
import { notificationKeys } from "@/integrations/notifications/keys.ts";
import {
  inboxReadDenied,
  useUnreadCounts,
} from "@/integrations/notifications/queries.ts";

import { RailItem } from "./RailItem.tsx";

export function InboxRailItem({
  active,
  collapsed,
  onNavigate,
}: {
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly onNavigate: () => void;
}) {
  const counts = useUnreadCounts();
  const total = counts.data?.total ?? 0;

  useActivityRefresh(notificationKeys.all);

  if (inboxReadDenied(counts.error)) return null;

  return (
    <RailItem
      collapsed={collapsed}
      onNavigate={onNavigate}
      to="/inbox"
      label="Inbox"
      icon="inbox"
      active={active}
      badge={
        total > 0 ? (
          <span className="ml-auto rounded-full bg-primary px-1.5 text-xs leading-5 font-semibold text-primary-foreground">
            {total > 99 ? "99+" : total}
            <span className="sr-only"> unread</span>
          </span>
        ) : undefined
      }
      collapsedLabel={total > 0 ? `Inbox ${String(total)} unread` : undefined}
    />
  );
}
