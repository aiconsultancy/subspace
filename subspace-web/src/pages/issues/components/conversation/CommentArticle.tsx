import { cn } from "cn";

import { FileTiles, Markdown } from "@/components/content/index.ts";
import { Avatar } from "@/components/patterns/Avatar.tsx";
import { DateText } from "@/components/patterns/DateText.tsx";
import { issueFiles } from "@/pages/issues/components/issue-files.ts";

import { CommentActions } from "./CommentActions.tsx";
import { CommentForm } from "./CommentForm.tsx";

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
  const author = comment.actualAuthor;
  const deleted = comment.deletedAt !== null;
  const editing = conversation.editingId === comment.id;

  return (
    <article className="flex flex-col gap-1.5">
      <header className="flex flex-wrap items-center gap-2 text-[13px]">
        <Avatar
          name={author.displayName}
          kind={author.kind}
          size="sm"
          decorative
        />
        <strong className="font-semibold">{author.displayName}</strong>
        <span className="text-muted-foreground">
          <DateText value={comment.displayCreatedAt} format="datetime" />
        </span>
        {comment.editedAt === null ? null : (
          <span className="text-muted-foreground">edited</span>
        )}
      </header>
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
          onCancel={() => {
            conversation.startEdit(null);
          }}
          onSubmit={async (body) => conversation.edit(comment, body)}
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
      {canDiscuss && !deleted && !editing ? (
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
