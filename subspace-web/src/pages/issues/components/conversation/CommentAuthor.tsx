import { Avatar } from "@/components/patterns/Avatar.tsx";
import { DateText } from "@/components/patterns/DateText.tsx";

import type { Comment } from "@/integrations/issues/types.ts";

export function CommentAuthor({ comment }: { readonly comment: Comment }) {
  const author = comment.actualAuthor;

  return (
    <header className="flex flex-wrap items-center gap-2 text-[13px]">
      <Avatar
        name={author.displayName}
        kind={author.kind}
        size="sm"
        decorative
      />
      <strong className="font-semibold">{author.displayName}</strong>
      {comment.needsAttention && comment.deletedAt === null ? (
        <span className="rounded bg-muted px-2 py-0.5 font-semibold text-warning">
          Needs attention
        </span>
      ) : null}
      <span className="text-muted-foreground">
        <DateText
          value={
            comment.kind === "status"
              ? (comment.editedAt ?? comment.displayCreatedAt)
              : comment.displayCreatedAt
          }
          format="datetime"
        />
      </span>
      {comment.editedAt === null ? null : (
        <span className="text-muted-foreground">edited</span>
      )}
    </header>
  );
}
