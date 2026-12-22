import { cn } from "cn";

import { DateText } from "@/components/patterns/DateText.tsx";
import { Button } from "@/components/ui/button.tsx";

import { typeLabels } from "./filters.ts";
import type { NotificationItem } from "@/integrations/notifications/types.ts";

export function InboxRow({
  item,
  busy,
  onOpen,
  onRead,
}: {
  readonly item: NotificationItem;
  readonly busy: boolean;
  readonly onOpen: () => void;
  readonly onRead: () => void;
}) {
  const action = item.isRead ? "Mark unread" : "Mark read";

  return (
    <li
      className={cn(
        "flex items-start gap-4 px-4 py-3",
        !item.isRead && "bg-hair",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>{typeLabels[item.type]}</span>
          <DateText value={item.createdAt} format="datetime" />
          {item.isRead ? null : (
            <span className="font-semibold text-primary">Unread</span>
          )}
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onOpen}
          className="max-w-full rounded-sm text-left font-semibold wrap-anywhere text-strong hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
        >
          {item.title}
        </button>
        <p className="text-sm wrap-anywhere text-muted-foreground">
          {item.body}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        aria-label={`${action}: ${item.title}`}
        onClick={onRead}
      >
        {action}
      </Button>
    </li>
  );
}
