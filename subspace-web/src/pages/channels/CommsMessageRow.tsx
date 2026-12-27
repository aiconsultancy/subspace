import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";
import { useReadRecord } from "@/integrations/chat/read-record.ts";
import { plainText } from "@/lib/irc/address.ts";

import { CommsRow } from "./CommsRow.tsx";

import type { FleetMessage } from "./use-comms.ts";

const kinds = {
  mention: { name: "Mention", tone: "text-tone-blue" },
  reply: { name: "Reply", tone: "text-muted-foreground" },
} as const;

/** One mention or reply in Comms; it opens at its place in the channel. */
export function CommsMessageRow({
  message,
}: {
  readonly message: FleetMessage;
}) {
  const { fleet, channel, line, thread, unread } = message;
  const { name, tone } = kinds[message.kind];
  const record = useReadRecord();

  return (
    <CommsRow
      fleetId={fleet.id}
      channel={channel}
      search={{
        tab: "messages",
        ...(line.id !== null && { message: line.id }),
        ...(thread !== null && { details: "thread", thread }),
      }}
      onOpen={() => {
        record.see(fleet.id, channel.name, [line]);
      }}
      icon={<Icon name={message.kind} className={tone} />}
      from={line.from}
      time={new Date(line.time).toISOString()}
    >
      <p className="text-muted-foreground">
        {name}
        {unread ? <span className="sr-only">, unread</span> : null}
      </p>
      <p
        className={cn(
          "line-clamp-3 wrap-anywhere",
          unread && "font-semibold text-strong",
        )}
      >
        {plainText(line.text)}
      </p>
    </CommsRow>
  );
}
