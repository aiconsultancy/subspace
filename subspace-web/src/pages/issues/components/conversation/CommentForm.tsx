import { useId, useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { textareaClass } from "@/pages/issues/components/fields.ts";

/** Puts the caret in the box when the form opens. */
function focusOnOpen(element: HTMLTextAreaElement | null) {
  element?.focus();
}

export interface CommentFormProps {
  readonly label: string;
  readonly initial: string;
  readonly submitLabel: string;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onSubmit: (body: string) => Promise<void>;
}

/** A reply or an edit: a labelled text box with Cancel and the action. */
export function CommentForm({
  label,
  initial,
  submitLabel,
  busy,
  onCancel,
  onSubmit,
}: CommentFormProps) {
  const id = useId();
  const [body, setBody] = useState(initial);

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit(body);
      }}
    >
      <label htmlFor={id} className="text-[13px] font-semibold">
        {label}
      </label>
      <textarea
        id={id}
        ref={focusOnOpen}
        value={body}
        onChange={(event) => {
          setBody(event.target.value);
        }}
        className={`${textareaClass} min-h-20`}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={busy || body.trim() === ""}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
