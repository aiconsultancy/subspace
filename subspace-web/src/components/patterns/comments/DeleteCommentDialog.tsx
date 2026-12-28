import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";

interface DeleteCommentDialogProps {
  readonly open: boolean;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/** Asks before a comment's text is removed. */
export function DeleteCommentDialog({
  open,
  busy,
  onCancel,
  onConfirm,
}: DeleteCommentDialogProps) {
  return (
    <ConfirmDialog
      open={open}
      question="Delete comment?"
      description="The text will be removed. Replies to it stay in the discussion."
      cancel="Keep comment"
      confirm="Delete comment"
      busy={busy}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
