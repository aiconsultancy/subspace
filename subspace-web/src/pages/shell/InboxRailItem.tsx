import { useActivityRefresh } from "@/integrations/live/activity.ts";
import { notificationKeys } from "@/integrations/notifications/keys.ts";
import {
  inboxReadDenied,
  useUnreadCounts,
} from "@/integrations/notifications/queries.ts";

import { RailBadge } from "./RailBadge.tsx";
import { RailItem } from "./RailItem.tsx";

export function InboxRailItem({
  active,
  collapsed,
  onNavigate,
  to,
  title,
}: {
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly onNavigate: () => void;
  readonly to: string;
  readonly title: string;
}) {
  const counts = useUnreadCounts();
  const total = counts.data?.total ?? 0;

  useActivityRefresh(notificationKeys.all);

  if (inboxReadDenied(counts.error)) return null;

  return (
    <RailItem
      collapsed={collapsed}
      onNavigate={onNavigate}
      to={to}
      label={title}
      icon="inbox"
      active={active}
      badge={
        total > 0 ? (
          <RailBadge label="unread">{total > 99 ? "99+" : total}</RailBadge>
        ) : undefined
      }
      collapsedLabel={
        total > 0 ? `${title} ${String(total)} unread` : undefined
      }
    />
  );
}
