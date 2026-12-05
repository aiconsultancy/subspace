import { Button } from "@/components/ui/button.tsx";

import { DiscardFooter } from "./DiscardFooter.tsx";

import type { DiscardGuard } from "./use-discard-guard.ts";

export interface FormFooterProps {
  /** The form the submit button sends. */
  readonly formId: string;
  readonly guard: DiscardGuard;
  /** The discard question, such as "Discard this decision?". */
  readonly question: string;
  /** The submit button's text, such as "Log decision" or "Saving…". */
  readonly submitLabel: string;
  readonly submitting: boolean;
}

/**
 * A drawer form's footer: Cancel (which asks first when the draft is
 * filled in, see `useDiscardGuard`) and the submit button, or the discard
 * question while it asks.
 */
export function FormFooter({
  formId,
  guard,
  question,
  submitLabel,
  submitting,
}: FormFooterProps) {
  if (guard.asking)
    return (
      <DiscardFooter
        question={question}
        onKeep={guard.handleKeep}
        onDiscard={guard.handleDiscard}
      />
    );

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={guard.handleClose}
      >
        Cancel
      </Button>
      <Button type="submit" form={formId} size="sm" disabled={submitting}>
        {submitLabel}
      </Button>
    </>
  );
}
