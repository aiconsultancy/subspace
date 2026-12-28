import { cn } from "cn";

import { useChat, useChatStatus } from "@/integrations/chat/use-chats.ts";

import type { FleetChannels } from "./channels.ts";

const hollow = "border border-muted-foreground";

const connections = {
  closed: ["Connecting", hollow],
  connecting: ["Connecting", hollow],
  connected: ["Connected", "bg-success"],
  offline: ["Reconnecting", "bg-warning"],
} as const;

/** Whether a fleet's chat is connected, beside its name in the list. */
export function FleetConnection({ fleet }: { readonly fleet: FleetChannels }) {
  const status = useChatStatus(useChat(fleet.id));

  const [label, dot] =
    fleet.chat === null
      ? ["Desktop only", hollow]
      : connections[status?.state ?? "closed"];

  return (
    <p className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span aria-hidden="true" className={cn("size-2 rounded-full", dot)} />
      {label}
    </p>
  );
}
