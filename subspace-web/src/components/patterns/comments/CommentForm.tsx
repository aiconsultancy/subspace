import { useId } from "react";

import { CommentMentionEditor } from "@/components/patterns/comment-mentions/CommentMentionEditor.tsx";
import { Button } from "@/components/ui/button.tsx";

export interface CommentFormProps {
  readonly label: string;
  /** The project whose people the text can mention. */
  readonly project: string;
  /** The draft, kept outside the form so that it can outlast it. */
  readonly value: string;
  readonly submitLabel: string;
  readonly busy: boolean;
  /** Why the last attempt failed. */
  readonly notice?: string | null;
  readonly focusOnOpen?: boolean;
  readonly onChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onCancel?: () => void;
}

/** A comment, a reply or an edit: a labelled text box with its buttons. */
export function CommentForm({
  label,
  project,
  value,
  submitLabel,
  busy,
  notice,
  focusOnOpen = false,
  onChange,
  onSubmit,
  onCancel,
}: CommentFormProps) {
  const id = useId();
  const blocked = busy || value.trim() === "";

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();

        if (!blocked) onSubmit();
      }}
    >
      <label htmlFor={id} className="text-[13px] font-semibold">
        {label}
      </label>
      <CommentMentionEditor
        id={id}
        focusOnOpen={focusOnOpen}
        project={project}
        value={value}
        onChange={onChange}
        className="min-h-20"
      />
      {notice ? (
        <p role="alert" className="text-sm text-danger">
          {notice}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        {onCancel === undefined ? null : (
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" size="sm" disabled={blocked}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
