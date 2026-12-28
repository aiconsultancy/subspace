import { CommentForm } from "@/components/patterns/comments/CommentForm.tsx";
import {
  commentDraftKey,
  useCommentDraft,
  useCommentDrafts,
} from "@/integrations/documents/comment-drafts.ts";
import { useWriteDocumentComment } from "@/integrations/documents/comment-writes.ts";

import type {
  CommentDraft,
  CommentTarget,
} from "@/integrations/documents/comment-drafts.ts";
import type { DocumentCommentWrite } from "@/integrations/documents/comment-writes.ts";
import type { DocumentComment } from "@/integrations/documents/comments.ts";
import type { DocumentComments } from "./use-document-comments.ts";

interface DraftFormProps {
  readonly comments: Pick<
    DocumentComments,
    "documentId" | "mentionable" | "readOnly"
  >;
  readonly target: CommentTarget;
  readonly label: string;
  readonly submitLabel: string;
  readonly hint?: string | undefined;
  readonly focusOnOpen?: boolean;
  /** A new comment's form is always there, so it has no Cancel while it can be sent. */
  readonly stays?: boolean;
  readonly toWrite: (draft: CommentDraft) => DocumentCommentWrite;
  /** After it was saved, with nothing typed since, or cancelled. */
  readonly onClose: (saved: DocumentComment | null) => void;
}

/**
 * The form for one draft in the store. When the person may no longer comment,
 * what they wrote stays, to be copied.
 */
export function DraftForm({
  comments: { documentId, mentionable, readOnly },
  target,
  label,
  submitLabel,
  hint,
  focusOnOpen = false,
  stays = false,
  toWrite,
  onClose,
}: DraftFormProps) {
  const key = commentDraftKey(documentId, target);
  const drafts = useCommentDrafts();
  const draft = useCommentDraft(key);
  const write = useWriteDocumentComment(documentId);
  const sending = draft?.sending === true;

  const send = async () => {
    const saved = await drafts.send(key, async (sent) =>
      write.mutateAsync(toWrite(sent)),
    );

    if (saved && drafts.get(key) === undefined) onClose(saved);
  };

  return (
    <CommentForm
      label={label}
      project={mentionable}
      placeholder={stays ? "Write a comment." : ""}
      hint={hint}
      value={draft?.text ?? ""}
      submitLabel={submitLabel}
      busy={sending || readOnly !== null}
      notice={
        readOnly === null
          ? (draft?.problem ?? null)
          : `${readOnly} Copy your text before you close it.`
      }
      focusOnOpen={focusOnOpen}
      canCancel={!sending}
      onChange={(text) => {
        drafts.change(key, { text });
      }}
      onSubmit={() => {
        void send();
      }}
      onCancel={
        stays && readOnly === null
          ? undefined
          : () => {
              drafts.close(key);
              onClose(null);
            }
      }
    />
  );
}
