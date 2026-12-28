import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";

import { JumpToNewest } from "./JumpToNewest.tsx";
import { ListHead } from "./ListHead.tsx";
import { ListNotices } from "./ListNotices.tsx";
import { MessageAnnouncer } from "./MessageAnnouncer.tsx";
import { MessageRows } from "./MessageRows.tsx";
import { NoMessages } from "./NoMessages.tsx";
import { useMessageList } from "./use-message-list.ts";

import type { Conversation } from "./conversation.ts";

export interface MessageListProps {
  readonly conversation: Conversation;
}

/** What was said in a channel, the newest message at the end. */
export function MessageList({ conversation }: MessageListProps) {
  const { fleet, view } = conversation;

  const {
    list,
    firstDay,
    rows,
    messages,
    state,
    newCount,
    isMissing,
    dismissMissing,
    retry,
    join,
    jump,
    focusList,
  } = useMessageList(conversation);

  return (
    <div className="relative isolate flex min-h-0 flex-1 flex-col">
      <ListNotices
        conversation={conversation}
        hasMessages={rows.length > 0}
        onJoin={join}
        onRetry={retry}
        isMissing={isMissing}
        onDismissMissing={dismissMissing}
        focusList={focusList}
      />
      <ScrollRegion
        ref={list}
        label="Messages"
        className="relative flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain [overflow-anchor:none]"
      >
        {rows.length === 0 ? (
          <div className="px-4 pt-5 md:px-8 md:pt-7">
            <NoMessages view={view} onRetry={retry} onJoin={join} />
          </div>
        ) : (
          // A few messages stand at the bottom, by the box to write one.
          <div className="relative mt-auto shrink-0">
            <ListHead view={view} onRetry={retry} firstDay={firstDay} />
            <MessageRows
              conversation={conversation}
              rows={rows}
              state={state}
            />
          </div>
        )}
      </ScrollRegion>
      {state.atNewest ? null : (
        <JumpToNewest count={newCount} onJump={jump} onLeave={focusList} />
      )}
      <MessageAnnouncer officers={fleet.officers} messages={messages} />
    </div>
  );
}
