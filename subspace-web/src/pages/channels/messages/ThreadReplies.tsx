import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button.tsx";

import { PanelSection } from "./PanelSection.tsx";
import { ReplyList } from "./ReplyList.tsx";
import { useThreadRead } from "./use-thread-read.ts";

import type { ReplyListProps } from "./ReplyList.tsx";

export interface ThreadRepliesProps extends ReplyListProps {
  /** The ID of the message the thread was opened at, which can be a reply. */
  readonly opened: string;
  readonly onShowEarlier: () => void;
}

/** How many replies a thread opens with, unless it opens at an older one. */
const mostReplies = 40;

/** The newest replies of a thread, those since, and on request the rest. */
export function ThreadReplies({
  conversation,
  began,
  replies,
  opened,
  onShowEarlier,
}: ThreadRepliesProps) {
  const { fleet, channel } = conversation;
  /** The first of the newest replies; undefined to show them all. */
  const [from, setFrom] = useState(() => replies.at(-mostReplies));

  const start = Math.max(
    0,
    replies.findIndex(
      (line) => from === undefined || line === from || line.id === opened,
    ),
  );

  const shown = useMemo(() => replies.slice(start), [replies, start]);

  useThreadRead(fleet, channel.name, shown);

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
      <ReplyList conversation={conversation} began={began} replies={shown} />
    </PanelSection>
  );
}
