import { useRef, useState } from "react";

import { notesLimit } from "@/pages/decisions/answering.ts";
import { useChangeDecisionStatus } from "@/integrations/decisions/mutations.ts";
import {
  describedBy,
  labelClass,
  textareaClass,
} from "@/pages/decisions/field-styles.ts";
import { lifecycleChanged } from "@/pages/decisions/lifecycle.ts";
import { useEditor } from "@/pages/decisions/use-editor.ts";

import { EditorButtons } from "./EditorButtons.tsx";
import { FieldError } from "./FieldError.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { EditorProps } from "@/pages/decisions/use-editor.ts";

export interface WithdrawEditorProps extends Omit<EditorProps, "onSaved"> {
  readonly onWithdrawn: (saved: DecisionDetail) => void;
}

/** Withdraw proposal: a reason is required. */
export function WithdrawEditor(props: WithdrawEditorProps) {
  const { reference, version, onWithdrawn, onCancel } = props;
  const status = useChangeDecisionStatus(reference);
  const [reason, setReason] = useState("");

  const field = useRef<HTMLTextAreaElement>(null);

  const editor = useEditor(
    field,
    props,
    ["withdrawalReason"],
    lifecycleChanged,
  );

  const saving = status.isPending;

  return (
    <form
      noValidate
      aria-busy={saving}
      className="flex flex-col gap-2.5"
      onSubmit={(event) => {
        event.preventDefault();

        if (saving) return;

        if (reason.trim() === "") {
          editor.invalid("Enter a reason for withdrawing this proposal.");

          return;
        }

        if (editor.stale()) return;

        editor.clear();
        status.mutate(
          { status: "withdrawn", withdrawalReason: reason.trim(), version },
          { onSuccess: onWithdrawn, onError: editor.fail },
        );
      }}
    >
      <label htmlFor="decision-withdrawal-reason" className={labelClass}>
        Reason for withdrawal
      </label>
      <textarea
        ref={field}
        id="decision-withdrawal-reason"
        rows={3}
        maxLength={notesLimit}
        required
        className={textareaClass}
        value={reason}
        readOnly={saving}
        aria-invalid={editor.fieldError === null ? undefined : true}
        aria-describedby={describedBy(
          editor.fieldError !== null && "decision-withdrawal-reason-error",
        )}
        onChange={(event) => {
          setReason(event.target.value);
        }}
      />
      {editor.fieldError === null ? null : (
        <FieldError id="decision-withdrawal-reason-error">
          {editor.fieldError}
        </FieldError>
      )}
      {editor.formError === null ? null : (
        <p role="alert" className="text-[13px] text-danger">
          {editor.formError}
        </p>
      )}
      <EditorButtons
        save="Confirm withdrawal"
        disabled={saving}
        onCancel={onCancel}
      />
    </form>
  );
}
