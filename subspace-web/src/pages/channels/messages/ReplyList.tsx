import { useState } from "react";

import { DateText } from "@/components/patterns/DateText.tsx";

import { moveBetweenMessages } from "./message-keys.ts";
import { MessageRow } from "./MessageRow.tsx";
import { RequestSteps } from "./RequestSteps.tsx";
import { readTimeline } from "./timeline.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";

export interface ReplyListProps {
  readonly conversation: Conversation;
  /** When the thread began; null while its first message is not loaded. */
  readonly began: number | null;
  /** Oldest first. */
  readonly replies: readonly ChatLine[];
}

/** Replies of a thread, among which the arrow keys move. */
export function ReplyList({ conversation, began, replies }: ReplyListProps) {
  /** The reply that has the focus, or had it last. */
  const [focused, setFocused] = useState<string>();
  const rows = readTimeline(replies);

  /** The one reply at which Tab stops. */
  const stop = rows.find(({ key }) => key === focused)?.key ?? rows.at(-1)?.key;

  return (
    // The keys and the focus are those of the replies in the list.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <ol
      onKeyDown={moveBetweenMessages}
      onFocus={({ target }) => {
        const key = target.closest("li")?.dataset["message"];

        // A preview that a reply opens has the focus outside the list.
        if (key !== undefined) setFocused(key);
      }}
    >
      {rows.map((row) => {
        if (row.type === "event") return null;

        if (row.type === "message")
          return (
            <li key={row.key} data-message={row.key}>
              <MessageRow
                conversation={conversation}
                line={row.line}
                continues={row.continues}
                inThread
                tabIndex={row.key === stop ? 0 : -1}
              />
              <RequestSteps conversation={conversation} line={row.line} />
            </li>
          );

        // Replies of the day the thread began need no date.
        return new Date(began ?? 0).toDateString() ===
          new Date(row.time).toDateString() ? null : (
          <li key={row.key} className="mt-2 text-xs text-muted-foreground">
            <DateText value={new Date(row.time).toISOString()} />
          </li>
        );
      })}
    </ol>
  );
}
