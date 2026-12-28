import { CommentForm } from "@/components/patterns/comments/CommentForm.tsx";

import { ArchivePaging } from "./ArchivePaging.tsx";
import { StatusSummary } from "./StatusSummary.tsx";
import { CommentArticle } from "./CommentArticle.tsx";

import { isStatus } from "./comment-filter.ts";

import type { Conversation } from "./use-conversation.ts";
import type { Thread } from "@/integrations/issues/api.ts";

export interface CommentThreadProps {
  readonly thread: Thread;
  readonly hidden: boolean;
  readonly conversation: Conversation;
  readonly canDiscuss: boolean;
  readonly userId: string;
}

/** A root comment, whether it is resolved, its replies and the reply form. */
export function CommentThread({
  thread,
  hidden,
  conversation,
  canDiscuss,
  userId,
}: CommentThreadProps) {
  const { root, replies } = thread;
  const resolver = root.resolvedBy?.displayName ?? null;

  return (
    <li
      hidden={hidden}
      className="flex flex-col gap-2.5 border-b border-line py-3"
    >
      {isStatus(thread) ? <StatusSummary thread={thread} /> : null}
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
      {root.replyCount > replies.length ? (
        <p className="text-[13px] text-muted-foreground">
          Only part of this thread is shown.
        </p>
      ) : null}
      {conversation.archive.archived ? (
        <ArchivePaging
          paging={conversation.archive.paging(thread)}
          what="replies"
          latest={replies.at(-1)?.id}
        />
      ) : null}
      {canDiscuss &&
      !conversation.archive.archived &&
      conversation.replyTo === root.id ? (
        <div className="ml-7">
          <CommentForm
            label="Reply"
            project={conversation.projectKey}
            value={conversation.draft}
            onChange={conversation.handleDraftChange}
            submitLabel="Reply"
            busy={conversation.busy}
            readOnly={conversation.sendingDraft}
            focusOnOpen
            onCancel={() => {
              conversation.startReply(null);
            }}
            onSubmit={() => {
              void conversation.reply(root, conversation.draft);
            }}
          />
        </div>
      ) : null}
    </li>
  );
}
