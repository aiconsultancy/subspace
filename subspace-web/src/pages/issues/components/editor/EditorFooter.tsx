import { Button } from "@/components/ui/button.tsx";

import { submitLabel } from "./editor-mode.ts";

export interface EditorFooterProps {
  readonly formId: string;
  readonly edit: boolean;
  readonly submitting: boolean;
  readonly onCancel: () => void;
}

/** Cancel, and Create issue or Save changes. */
export function EditorFooter({
  formId,
  edit,
  submitting,
  onCancel,
}: EditorFooterProps) {
  return (
    <>
      <Button variant="ghost" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      <Button type="submit" form={formId} size="sm" disabled={submitting}>
        {submitLabel(submitting, edit)}
      </Button>
    </>
  );
}
