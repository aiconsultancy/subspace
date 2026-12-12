import { Button } from "@/components/ui/button.tsx";

import { CommentArticle } from "./CommentArticle.tsx";
import { CommentForm } from "./CommentForm.tsx";

import type { Conversation } from "./use-conversation.ts";
import type { Thread } from "@/integrations/issues/api.ts";

export interface CommentThreadProps {
  readonly thread: Thread;
  readonly conversation: Conversation;
  readonly canDiscuss: boolean;
  readonly onArchive: ((root: Thread["root"]) => Promise<void>) | undefined;
  readonly userId: string;
}

/** A root comment, whether it is resolved, its replies and the reply form. */
export function CommentThread({
  thread,
  conversation,
  canDiscuss,
  userId,
  onArchive,
}: CommentThreadProps) {
  const { root, replies } = thread;

  const hasOpenForm =
    conversation.replyTo === root.id ||
    conversation.editingId === root.id ||
    replies.some((reply) => reply.id === conversation.editingId);

  const resolver = root.resolvedBy?.displayName ?? null;

  return (
    <li className="flex flex-col gap-2.5 border-b border-line py-3">
      <CommentArticle
        comment={root}
        thread={thread}
        conversation={conversation}
        canDiscuss={canDiscuss}
        userId={userId}
      />
      {root.resolved ? (
        <p className="text-[13px] font-semibold text-success">
          {resolver === null ? "Resolved" : `Resolved by ${resolver}`}
        </p>
      ) : null}
      {onArchive ? (
        <Button
          className="self-start"
          variant="ghost"
          size="sm"
          disabled={conversation.busy || hasOpenForm}
          onClick={() => {
            void onArchive(root);
          }}
        >
          Archive thread
        </Button>
      ) : null}
      {replies.length === 0 ? null : (
        <ol className="ml-3.5 flex flex-col gap-2.5 border-l-2 border-line pl-3.5">
          {replies.map((reply) => (
            <li key={reply.id}>
              <CommentArticle
                comment={reply}
                thread={null}
                conversation={conversation}
                canDiscuss={canDiscuss}
                userId={userId}
              />
            </li>
          ))}
        </ol>
      )}
      {canDiscuss && conversation.replyTo === root.id ? (
        <div className="ml-7">
          <CommentForm
            label="Reply"
            value={conversation.draft}
            onChange={conversation.handleDraftChange}
            submitLabel="Reply"
            busy={conversation.busy}
            onCancel={() => {
              conversation.startReply(null);
            }}
            onSubmit={async (body) => conversation.reply(root, body)}
          />
        </div>
      ) : null}
    </li>
  );
}
