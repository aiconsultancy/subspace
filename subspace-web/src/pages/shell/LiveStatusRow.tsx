import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";
import { useLiveStatus } from "@/integrations/live/hooks.ts";

import { liveLabels } from "./live-labels.ts";

import type { LiveStatus } from "@/lib/live/live-updates.ts";

const dots: Readonly<Record<LiveStatus, string>> = {
  off: "bg-muted-foreground",
  idle: "bg-muted-foreground",
  connecting: "bg-warning/50",
  live: "bg-success",
  reconnecting: "bg-warning/50",
  unavailable: "bg-danger",
};

/** The live connection's state in the account menu. Not interactive. */
export function LiveStatusRow() {
  const status = useLiveStatus();

  return (
    <p
      data-live-status={status}
      className="flex h-8 items-center gap-2.5 px-2 text-xs text-muted-foreground"
    >
      <span className="relative inline-flex shrink-0">
        <Icon name="live" />
        <span
          aria-hidden="true"
          className={cn(
            "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-popover",
            dots[status],
          )}
        />
      </span>
      <span className="truncate">{liveLabels[status]}</span>
    </p>
  );
}
