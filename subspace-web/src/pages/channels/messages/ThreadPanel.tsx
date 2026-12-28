import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";

import { MessageAnnouncer } from "./MessageAnnouncer.tsx";
import { MessageBox } from "./MessageBox.tsx";
import { ReadOnlyBox } from "./ReadOnlyBox.tsx";
import { ThreadReplies } from "./ThreadReplies.tsx";
import { ThreadStart } from "./ThreadStart.tsx";
import { useFollowEnd } from "./use-follow-end.ts";
import { useOpenThread } from "./use-open-thread.ts";
import { useOpenedReply } from "./use-opened-reply.ts";

import type { Conversation } from "./conversation.ts";

export interface ThreadPanelProps {
  readonly conversation: Conversation;
  /** The ID of its first message, or of the reply to open it at. */
  readonly opened: string;
}

/** A thread: its first message, how that request stands, and the replies. */
export function ThreadPanel({ conversation, opened }: ThreadPanelProps) {
  const { root, first, replies } = useOpenThread(conversation, opened);
  const { region, toEnd, goTo } = useFollowEnd();

  useOpenedReply(region, opened, goTo);

  // The button that was pressed goes, and would drop the focus.
  const takeFocus = () => {
    region.current?.focus({ preventScroll: true });
  };

  return (
    <>
      <ScrollRegion
        ref={region}
        label="Thread"
        className="relative min-h-0 space-y-4.5 overflow-y-auto p-4"
      >
        <ThreadStart
          conversation={conversation}
          first={first}
          onLoad={takeFocus}
        />
        {replies.length === 0 ? null : (
          <ThreadReplies
            key={root}
            conversation={conversation}
            began={first?.time ?? null}
            replies={replies}
            opened={opened}
            onShowEarlier={takeFocus}
          />
        )}
      </ScrollRegion>
      <div className="relative shrink-0 px-4 pb-4">
        <MessageAnnouncer
          key={root}
          officers={conversation.fleet.officers}
          messages={first === undefined ? replies : [first, ...replies]}
        />
        {conversation.fleet.canMessage ? (
          <MessageBox
            conversation={conversation}
            thread={root}
            onSend={toEnd}
          />
        ) : (
          <ReadOnlyBox />
        )}
      </div>
    </>
  );
}
