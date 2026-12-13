import { Markdown } from "@/components/content/index.ts";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Button } from "@/components/ui/button.tsx";
import { formatDate } from "@/lib/format/dates.ts";

import type { DecisionComment } from "@/integrations/decisions/comments.ts";

interface DecisionCommentRowProps {
  readonly comment: DecisionComment;
  readonly canEdit: boolean;
  readonly canRemove: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}

export function DecisionCommentRow({
  comment,
  canEdit,
  canRemove,
  onEdit,
  onRemove,
}: DecisionCommentRowProps) {
  const { author, body, createdAt, editedAt, deletedAt } = comment;

  return (
    <article
      id={`comment-${comment.id}`}
      className="flex min-w-0 flex-col gap-2 border-b border-line pb-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PersonChip
          person={{
            name: author.displayName,
            kind: author.kind,
            former: !author.available,
          }}
          details={
            <time dateTime={createdAt}>
              {formatDate(createdAt, "datetime")}
              {editedAt === null ? "" : " · edited"}
            </time>
          }
        />
        {deletedAt === null ? (
          <div className="flex items-center gap-1">
            {canEdit ? (
              <Button type="button" variant="ghost" size="xs" onClick={onEdit}>
                Edit
              </Button>
            ) : null}
            {canRemove ? (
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
