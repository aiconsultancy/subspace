import { CommentMentionEditor } from "@/components/patterns/comment-mentions/CommentMentionEditor.tsx";

import { Button } from "@/components/ui/button.tsx";

import type { Conversation } from "./use-conversation.ts";

/**
 * The new comment box. Its text is kept by the conversation, so it
 * survives the box moving when the comment order changes.
 */
export function Composer({
  conversation,
}: {
  readonly conversation: Conversation;
}) {
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void conversation.comment();
      }}
    >
      <label htmlFor="issue-comment" className="text-[13px] font-semibold">
        Add a comment
      </label>
      <CommentMentionEditor
        id="issue-comment"
        project={conversation.projectKey}
        placeholder="Write a comment."
        value={conversation.newComment}
        readOnly={conversation.sendingNewComment}
        onChange={conversation.handleNewCommentChange}
        className="min-h-22"
      />
      <div className="flex flex-wrap items-center justify-between gap-2 max-[640px]:flex-col max-[640px]:items-start">
        <p className="text-xs text-muted-foreground">
          Markdown works as in Subspace Desktop.
        </p>
        <Button type="submit" size="sm" disabled={conversation.busy}>
          Comment
        </Button>
      </div>
    </form>
  );
}
