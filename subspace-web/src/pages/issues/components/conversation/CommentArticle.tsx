import { cn } from "cn";

import { FileTiles, Markdown } from "@/components/content/index.ts";
import { CommentForm } from "@/components/patterns/comments/CommentForm.tsx";
import { useCommentAnchor } from "@/lib/hooks/use-comment-anchor.ts";
import { issueFiles } from "@/pages/issues/components/issue-files.ts";

import { CommentAuthor } from "./CommentAuthor.tsx";
import { CommentActions } from "./CommentActions.tsx";

import type { Conversation } from "./use-conversation.ts";
import type { Thread } from "@/integrations/issues/api.ts";
import type { Comment } from "@/integrations/issues/types.ts";

export interface CommentArticleProps {
  readonly comment: Comment;
  /** The thread when the comment is its root; null for replies. */
  readonly thread: Thread | null;
  readonly conversation: Conversation;
  readonly canDiscuss: boolean;
  readonly userId: string;
}

/**
 * One comment: author and time, then the body, its files and actions, or
 * the edit form in their place.
 */
export function CommentArticle({
  comment,
  thread,
  conversation,
  canDiscuss,
  userId,
}: CommentArticleProps) {
  const { id, tabIndex, ref } = useCommentAnchor(comment.id);
  const author = comment.actualAuthor;
  const deleted = comment.deletedAt !== null;

  const editing =
    canDiscuss &&
    !conversation.archive.archived &&
    conversation.editingId === comment.id;

  return (
    <article
      id={id}
      tabIndex={tabIndex}
      ref={ref}
      className="flex flex-col gap-1.5 rounded-sm focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <CommentAuthor comment={comment} />
      {deleted ? (
        <p className="text-[13px] text-muted-foreground">
          This comment was deleted.
        </p>
      ) : null}
      {!deleted && editing && conversation.newerText !== null ? (
        <section
          aria-label="The newer comment"
          className="flex flex-col gap-1 rounded-md border border-line p-2.5 text-sm"
        >
          <p className="text-xs text-muted-foreground">
            The comment now reads:
          </p>
          <Markdown source={conversation.newerText} />
        </section>
      ) : null}
      {!deleted && editing ? (
        <CommentForm
          label="Edit comment"
          project={conversation.projectKey}
          value={conversation.draft}
          onChange={conversation.handleDraftChange}
          submitLabel="Save"
          busy={conversation.busy}
          readOnly={conversation.sendingDraft}
          focusOnOpen
          onCancel={() => {
            conversation.startEdit(null);
          }}
          onSubmit={() => {
            void conversation.edit(comment, conversation.draft);
          }}
        />
      ) : null}
      {!deleted && !editing ? (
        <div
          className={cn(
            "text-sm",
            thread?.root.resolved === true && "opacity-75",
          )}
        >
          <Markdown source={comment.body} />
        </div>
      ) : null}
      {deleted || editing || comment.media.length === 0 ? null : (
        <FileTiles
          compact
          label="Files"
          tiles={issueFiles(comment.media).map((file) => ({ file }))}
        />
      )}
      {canDiscuss && !editing ? (
        <CommentActions
          comment={comment}
          thread={thread}
          own={author.userId === userId}
          conversation={conversation}
        />
      ) : null}
    </article>
  );
}
