import { Markdown } from "@/components/content/index.ts";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Button } from "@/components/ui/button.tsx";
import { formatDate } from "@/lib/format/dates.ts";
import { useCommentAnchor } from "@/lib/hooks/use-comment-anchor.ts";

import type { ReactNode } from "react";
import type { ChipPerson } from "@/components/patterns/PersonChip.tsx";

export interface CommentRowProps {
  readonly comment: {
    readonly id: string;
    readonly body: string;
    readonly createdAt: string;
    readonly editedAt: string | null;
    readonly deletedAt: string | null;
  };
  readonly author: ChipPerson;
  readonly badge?: ReactNode;
  /** Disable while a parent coordinates revealing and focusing a linked row. */
  readonly autoFocusLink?: boolean;
  /** Pass null when the person may not. */
  readonly onEdit: (() => void) | null;
  readonly onRemove: (() => void) | null;
}

/** One comment or reply: who wrote it and when, what they may do, its text. */
export function CommentRow({
  comment,
  author,
  badge,
  autoFocusLink = true,
  onEdit,
  onRemove,
}: CommentRowProps) {
  const { id, tabIndex, ref } = useCommentAnchor(comment.id, autoFocusLink);
  const { body, createdAt, editedAt, deletedAt } = comment;

  return (
    <article
      id={id}
      tabIndex={tabIndex}
      ref={ref}
      className="flex min-w-0 flex-col gap-2 rounded-sm border-b border-line pb-2 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PersonChip
          person={author}
          details={
            <time dateTime={createdAt}>
              {formatDate(createdAt, "datetime")}
              {editedAt === null ? "" : " · edited"}
            </time>
          }
        />
        {deletedAt === null ? badge : null}
        {deletedAt === null ? (
          <div className="flex items-center gap-1">
            {onEdit ? (
              <Button type="button" variant="ghost" size="xs" onClick={onEdit}>
                Edit
              </Button>
            ) : null}
            {onRemove ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={onRemove}
              >
                Delete
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {deletedAt === null ? (
        <Markdown source={body} />
      ) : (
        <p className="text-sm text-muted-foreground">Comment deleted</p>
      )}
    </article>
  );
}
