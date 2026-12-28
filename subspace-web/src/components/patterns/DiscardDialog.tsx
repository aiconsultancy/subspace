import { useLayoutEffect, useRef } from "react";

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
  const opener = useRef<Element>(null);

  // Read before the dialog takes focus: without a trigger, it gives none back.
  useLayoutEffect(() => {
    if (guard.asking) opener.current = document.activeElement;
  }, [guard.asking]);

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
      onCloseAutoFocus={() => {
        // Discarding may already have moved focus to what comes next.
        if (document.activeElement !== document.body) return;

        if (opener.current instanceof HTMLElement) opener.current.focus();
      }}
    />
  );
}
