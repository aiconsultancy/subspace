import { useState } from "react";

import { CommentRow } from "@/components/patterns/comments/CommentRow.tsx";
import { DeleteCommentDialog } from "@/components/patterns/comments/DeleteCommentDialog.tsx";
import { useCommentDraft } from "@/integrations/documents/comment-drafts.ts";
import { chipPerson } from "@/pages/issues/components/people.ts";

import { DraftForm } from "./DraftForm.tsx";

import type { DocumentComment } from "@/integrations/documents/comments.ts";
import type { DocumentComments } from "./use-document-comments.ts";
import type { ThreadWrites } from "./use-thread-writes.ts";

interface ThreadCommentProps {
  readonly comment: DocumentComment;
  readonly comments: DocumentComments;
  readonly writes: ThreadWrites;
}

/** A comment or a reply, with the form that edits it and the question before it goes. */
export function ThreadComment({
  comment,
  comments,
  writes,
}: ThreadCommentProps) {
  const { id, body, version, actualAuthor } = comment;
  const target = { on: "edit", comment: id } as const;
  const edit = useCommentDraft(comments.documentId, target);
  const editing = edit.draft !== undefined;
  const [opened, setOpened] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const writable = comments.readOnly === null && !editing;
  const own = actualAuthor.userId === comments.userId;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <CommentRow
        comment={comment}
        autoFocusLink={false}
        author={chipPerson(actualAuthor)}
        onEdit={
          writable && own
            ? () => {
                edit.change({ text: body, original: body, version });
                setOpened(true);
              }
            : null
        }
        onRemove={
          writable
            ? () => {
                setDeleting(true);
              }
            : null
        }
      />
      {editing ? (
        <DraftForm
          comments={comments}
          target={target}
          focusOnOpen={opened}
          onClose={writes.handleClosed}
        />
      ) : null}
      <DeleteCommentDialog
        open={deleting}
        busy={writes.busy}
        onCancel={() => {
          setDeleting(false);
        }}
        onConfirm={() => {
          setDeleting(false);
          void writes.run({ action: "delete", id, version });
        }}
      />
    </div>
  );
}
