import { cn } from "cn";

import { useReadRecord } from "@/integrations/chat/read-record.ts";
import { plainText } from "@/lib/irc/address.ts";

import { CommsRow } from "./CommsRow.tsx";

import type { FleetMessage } from "./use-comms.ts";

/** Each kind's name and sign, which is drawn as `Icon` draws its glyphs. */
const kinds = {
  mention: {
    name: "Mention",
    tone: "text-tone-blue",
    path: "M8 12a4 4 0 108 0 4 4 0 10-8 0M16 8v5a3 3 0 006 0v-1a10 10 0 10-4 8",
  },
  reply: {
    name: "Reply",
    tone: "text-muted-foreground",
    path: "M9 7L4 12l5 5M4 12h11a5 5 0 015 5v2",
  },
} as const;

/** One mention or reply in Comms; it opens at its place in the channel. */
export function CommsMessageRow({
  message,
}: {
  readonly message: FleetMessage;
}) {
  const { fleet, channel, line, thread, unread } = message;
  const { name, tone, path } = kinds[message.kind];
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
      icon={
        <svg
          width={16}
          height={16}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={tone}
        >
          <path d={path} />
        </svg>
      }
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
