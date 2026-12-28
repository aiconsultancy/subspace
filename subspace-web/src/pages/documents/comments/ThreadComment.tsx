import { useState } from "react";

import { CommentRow } from "@/components/patterns/comments/CommentRow.tsx";
import { DeleteCommentDialog } from "@/components/patterns/comments/DeleteCommentDialog.tsx";
import {
  commentDraftKey,
  useCommentDraft,
  useCommentDrafts,
} from "@/integrations/documents/comment-drafts.ts";
import { agentRank } from "@/pages/issues/components/people.ts";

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
  const key = commentDraftKey(comments.documentId, target);
  const drafts = useCommentDrafts();
  const editing = useCommentDraft(key) !== undefined;
  const [opened, setOpened] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const writable = comments.readOnly === null && !editing;
  const own = actualAuthor.userId === comments.userId;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <CommentRow
        comment={comment}
        author={{
          name: actualAuthor.displayName,
          kind: actualAuthor.kind,
          agentRank: agentRank(actualAuthor),
          former: actualAuthor.isFormerMember,
        }}
        onEdit={
          writable && own
            ? () => {
                drafts.change(key, { text: body, original: body, version });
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
          label="Edit comment"
          submitLabel="Save"
          focusOnOpen={opened}
          toWrite={(draft) => ({
            action: "edit",
            id,
            version: draft.version,
            body: draft.text,
          })}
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
