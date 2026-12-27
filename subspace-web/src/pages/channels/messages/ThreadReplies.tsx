import { Fragment, useMemo, useState } from "react";

import { DateText } from "@/components/patterns/DateText.tsx";
import { Button } from "@/components/ui/button.tsx";

import { MessageRow } from "./MessageRow.tsx";
import { PanelSection } from "./PanelSection.tsx";
import { RequestSteps } from "./RequestSteps.tsx";
import { readTimeline } from "./timeline.ts";
import { useThreadRead } from "./use-thread-read.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";

export interface ThreadRepliesProps {
  readonly conversation: Conversation;
  /** When the thread began; null while its first message is not loaded. */
  readonly began: number | null;
  /** At least one, oldest first. */
  readonly replies: readonly ChatLine[];
  readonly onShowEarlier: () => void;
}

/** How many replies a thread opens with. */
const mostReplies = 40;

/** The newest replies of a thread, those since, and on request the rest. */
export function ThreadReplies({
  conversation,
  began,
  replies,
  onShowEarlier,
}: ThreadRepliesProps) {
  const { fleet, channel } = conversation;
  const [from, setFrom] = useState(() => replies.at(-mostReplies));
  const start = from === undefined ? 0 : Math.max(0, replies.indexOf(from));
  const shown = useMemo(() => replies.slice(start), [replies, start]);

  useThreadRead(fleet.id, channel.name, shown);

  return (
    <PanelSection heading="Replies">
      {start > 0 ? (
        <Button
          variant="outline"
          size="sm"
          className="mb-2 max-md:h-11"
          onClick={() => {
            setFrom(undefined);
            onShowEarlier();
          }}
        >
          Show earlier replies
        </Button>
      ) : null}
      {readTimeline(shown).map((row) => {
        if (row.type === "event") return null;

        if (row.type === "message")
          return (
            <Fragment key={row.key}>
              <MessageRow
                conversation={conversation}
                line={row.line}
                continues={row.continues}
                inThread
              />
              <RequestSteps conversation={conversation} line={row.line} />
            </Fragment>
          );

        // Replies of the day the thread began need no date.
        return new Date(began ?? 0).toDateString() ===
          new Date(row.time).toDateString() ? null : (
          <p key={row.key} className="mt-2 text-xs text-muted-foreground">
            <DateText value={new Date(row.time).toISOString()} />
          </p>
        );
      })}
    </PanelSection>
  );
}
