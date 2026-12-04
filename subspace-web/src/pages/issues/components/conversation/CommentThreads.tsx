import { CommentThread } from "./CommentThread.tsx";

import type { Conversation } from "./use-conversation.ts";
import type { Thread } from "@/integrations/issues/api.ts";

export interface CommentThreadsProps {
  readonly threads: readonly Thread[];
  readonly conversation: Conversation;
  readonly canDiscuss: boolean;
  readonly userId: string;
}

/** The issue's comment threads, oldest first, under "Comments"; a note when there are none. */
export function CommentThreads({
  threads,
  conversation,
  canDiscuss,
  userId,
}: CommentThreadsProps) {
  if (threads.length === 0)
    return (
      <p className="text-[13px] text-muted-foreground">No comments yet.</p>
    );

  return (
    <div className="flex flex-col gap-2">
      <h4 className="mt-2 text-sm font-semibold text-strong">Comments</h4>
      <ol className="flex flex-col">
        {threads.map((thread) => (
          <CommentThread
            key={thread.root.id}
            thread={thread}
            conversation={conversation}
            canDiscuss={canDiscuss}
            userId={userId}
          />
        ))}
      </ol>
    </div>
  );
}
