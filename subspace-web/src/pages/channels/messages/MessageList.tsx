import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";

import { MessageRow } from "./MessageRow.tsx";
import { readTimeline } from "./timeline.ts";

import type { Conversation } from "./conversation.ts";

export interface MessageListProps {
  readonly conversation: Conversation;
}

/** What was said in a channel, the newest message at the end. */
export function MessageList({ conversation }: MessageListProps) {
  return (
    <ScrollRegion
      label="Messages"
      className="relative min-h-0 flex-1 overflow-y-auto"
    >
      {readTimeline(conversation.view.lines).map((row) =>
        row.type === "message" ? (
          <MessageRow
            key={row.key}
            conversation={conversation}
            line={row.line}
            continues={row.continues}
          />
        ) : null,
      )}
    </ScrollRegion>
  );
}
