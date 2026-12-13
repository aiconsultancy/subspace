import { Callout } from "@/components/patterns/Callout.tsx";

import { Composer } from "./Composer.tsx";

import type { Conversation } from "./use-conversation.ts";

export interface CommentWriterProps {
  readonly conversation: Conversation;
  /** The person may comment; viewers see a note in the box's place. */
  readonly canDiscuss: boolean;
}

/**
 * The notice after a failed write and the new comment box, or the note
 * for viewers: above the threads when the newest come first, under them
 * when the oldest do, 12 px from what comes before it either way.
 */
export function CommentWriter({
  conversation,
  canDiscuss,
}: CommentWriterProps) {
  return (
    <div className="mt-1 flex flex-col gap-3">
      {conversation.notice === null ? null : (
        <Callout tone="warning">{conversation.notice}</Callout>
      )}
      {canDiscuss ? (
        <Composer conversation={conversation} />
      ) : (
        <p className="text-[13px] text-muted-foreground">
          Viewers can read comments but not add them.
        </p>
      )}
    </div>
  );
}
