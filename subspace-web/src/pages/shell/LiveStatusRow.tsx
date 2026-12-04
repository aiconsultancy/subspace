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

export interface LiveStatusRowProps {
  readonly collapsed: boolean;
}

/** The live connection's state in the rail foot. Not interactive. */
export function LiveStatusRow({ collapsed }: LiveStatusRowProps) {
  const status = useLiveStatus();
  const label = liveLabels[status];

  return (
    <p
      title={collapsed ? label : undefined}
      data-live-status={status}
      className={cn(
        "flex h-8 items-center gap-2.5 px-2 text-xs text-muted-foreground",
        collapsed && "justify-center",
      )}
    >
      <span className="relative inline-flex shrink-0">
        <Icon name="live" />
        <span
          aria-hidden="true"
          className={cn(
            "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-sidebar",
            dots[status],
          )}
        />
      </span>
      <span className={cn("truncate", collapsed && "sr-only")}>{label}</span>
    </p>
  );
}
