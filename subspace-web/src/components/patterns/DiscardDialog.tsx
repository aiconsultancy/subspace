import { ConfirmDialog } from "./ConfirmDialog.tsx";

import type { DiscardGuard } from "./use-discard-guard.ts";

export interface DiscardDialogProps {
  readonly guard: DiscardGuard;
  /** The question, such as "Leave this page?". */
  readonly question: string;
  readonly description?: string;
  readonly confirm?: string;
  readonly busy?: boolean;
}

/**
 * The discard question as a dialog, for a page's own draft (a drawer
 * puts `DiscardFooter` in its footer instead). It shows while the guard
 * asks: leaving the page with a filled-in draft.
 */
export function DiscardDialog({
  guard,
  question,
  description = "What you entered is lost.",
  confirm = "Discard",
  busy = false,
}: DiscardDialogProps) {
  return (
    <ConfirmDialog
      open={guard.asking}
      question={question}
      description={description}
      cancel="Keep editing"
      confirm={confirm}
      busy={busy}
      onCancel={guard.handleKeep}
      onConfirm={guard.handleDiscard}
    />
  );
}
