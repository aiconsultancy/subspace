import { useEffect } from "react";

import { CommentForm } from "@/components/patterns/comments/CommentForm.tsx";
import {
  useCommentDraft,
  useSendCommentDraft,
} from "@/integrations/documents/comment-drafts.ts";

import type { CommentTarget } from "@/integrations/documents/comment-drafts.ts";
import type { DocumentComment } from "@/integrations/documents/comments.ts";
import type { DocumentComments } from "./use-document-comments.ts";

const words = {
  document: { label: "Add a comment", submitLabel: "Comment" },
  reply: { label: "Reply", submitLabel: "Reply" },
  edit: { label: "Edit comment", submitLabel: "Save" },
} as const;

interface DraftFormProps {
  readonly comments: Pick<
    DocumentComments,
    "documentId" | "mentionable" | "readOnly"
  >;
  readonly target: CommentTarget;
  readonly hint?: string | undefined;
  readonly focusOnOpen?: boolean;
  /** After it was saved or cancelled. */
  readonly onClose: (saved: DocumentComment | null) => void;
}

/**
 * The form for one draft. When the person may no longer comment, what they
 * wrote stays, to be copied.
 */
export function DraftForm({
  comments: { documentId, mentionable, readOnly },
  target,
  hint,
  focusOnOpen = false,
  onClose,
}: DraftFormProps) {
  const { draft, change, close } = useCommentDraft(documentId, target);
  const send = useSendCommentDraft(documentId, target);
  const { label, submitLabel } = words[target.on];
  const sending = draft?.sending === true;
  const blocked = sending || readOnly !== null;
  // It is always there, so it has no Cancel while it can be sent.
  const stays = target.on === "document";

  const outdated = readOnly !== null && (draft?.problem ?? null) !== null;

  // Why nobody can comment now stands instead of an earlier refusal, which
  // would be wrong once they can again.
  useEffect(() => {
    if (outdated) change({ problem: null });
  }, [outdated, change]);

  const submit = async () => {
    const saved = await send();

    if (saved) onClose(saved);
  };

  return (
    <CommentForm
      label={label}
      project={mentionable}
      placeholder={stays ? "Write a comment." : ""}
      hint={hint}
      value={draft?.text ?? ""}
      submitLabel={submitLabel}
      busy={blocked}
      readOnly={blocked}
      notice={
        readOnly === null
          ? (draft?.problem ?? null)
          : `${readOnly} Copy your text before you close it.`
      }
      focusOnOpen={focusOnOpen}
      canCancel={!sending}
      onChange={(text) => {
        change({ text });
      }}
      onSubmit={() => {
        void submit();
      }}
      onCancel={
        stays && readOnly === null
          ? undefined
          : () => {
              close();
              onClose(null);
            }
      }
    />
  );
}
