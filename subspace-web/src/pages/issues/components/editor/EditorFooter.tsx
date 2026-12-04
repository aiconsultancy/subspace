import { DiscardFooter } from "@/components/patterns/DiscardFooter.tsx";
import { Button } from "@/components/ui/button.tsx";

import { submitLabel } from "./editor-mode.ts";

import type { DiscardGuard } from "@/components/patterns/use-discard-guard.ts";

export interface EditorFooterProps {
  readonly formId: string;
  readonly edit: boolean;
  readonly submitting: boolean;
  readonly guard: DiscardGuard;
}

/** Cancel, and Create issue or Save changes; or the discard question. */
export function EditorFooter({
  formId,
  edit,
  submitting,
  guard,
}: EditorFooterProps) {
  if (guard.asking)
    return (
      <DiscardFooter
        question={edit ? "Discard your changes?" : "Discard this issue?"}
        onKeep={guard.handleKeep}
        onDiscard={guard.handleDiscard}
      />
    );

  return (
    <>
      <Button variant="ghost" size="sm" onClick={guard.handleClose}>
        Cancel
      </Button>
      <Button type="submit" form={formId} size="sm" disabled={submitting}>
        {submitLabel(submitting, edit)}
      </Button>
    </>
  );
}
