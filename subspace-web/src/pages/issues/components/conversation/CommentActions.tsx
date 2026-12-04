import { Button } from "@/components/ui/button.tsx";

import type { Conversation } from "./use-conversation.ts";
import type { Thread } from "@/integrations/issues/api.ts";
import type { Comment } from "@/integrations/issues/types.ts";

export interface CommentActionsProps {
  readonly comment: Comment;
  /** The thread when the comment is its root; null for replies. */
  readonly thread: Thread | null;
  /** The person wrote it. */
  readonly own: boolean;
  readonly conversation: Conversation;
}

/** Reply, Edit, and Resolve thread or Reopen thread, as each applies. */
export function CommentActions({
  comment,
  thread,
  own,
  conversation,
}: CommentActionsProps) {
  const resolved = thread?.root.resolved === true;
  const canReply = thread !== null && !resolved;
  const canResolve = thread !== null && !resolved && thread.replies.length > 0;

  if (!canReply && !own && !canResolve && !resolved) return null;

  return (
    <div className="flex flex-wrap gap-1">
      {canReply ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            conversation.startReply(comment.id);
          }}
        >
          Reply
        </Button>
      ) : null}
      {own ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            conversation.startEdit(comment.id);
          }}
        >
          Edit
        </Button>
      ) : null}
      {canResolve || (thread !== null && resolved) ? (
        <Button
          variant="ghost"
          size="sm"
          disabled={conversation.busy}
          onClick={() => {
            void conversation.setResolved(comment, !resolved);
          }}
        >
          {resolved ? "Reopen thread" : "Resolve thread"}
        </Button>
      ) : null}
    </div>
  );
}
