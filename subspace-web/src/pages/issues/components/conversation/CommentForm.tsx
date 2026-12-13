import { Textarea } from "@/components/ui/input.tsx";
import { useId } from "react";

import { Button } from "@/components/ui/button.tsx";

/** Puts the caret in the box when the form opens. */
function focusOnOpen(element: HTMLTextAreaElement | null) {
  element?.focus();
}

export interface CommentFormProps {
  readonly label: string;
  /** The draft, kept by the conversation so it outlasts the form. */
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly submitLabel: string;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onSubmit: (body: string) => Promise<void>;
}

/** A reply or an edit: a labelled text box with Cancel and the action. */
export function CommentForm({
  label,
  value,
  onChange,
  submitLabel,
  busy,
  onCancel,
  onSubmit,
}: CommentFormProps) {
  const id = useId();

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit(value);
      }}
    >
      <label htmlFor={id} className="text-[13px] font-semibold">
        {label}
      </label>
      <Textarea
        id={id}
        ref={focusOnOpen}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className="min-h-20"
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={busy || value.trim() === ""}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
