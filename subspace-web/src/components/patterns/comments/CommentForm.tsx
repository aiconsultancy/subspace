import { useId } from "react";

import { CommentMentionEditor } from "@/components/patterns/comment-mentions/CommentMentionEditor.tsx";
import { Button } from "@/components/ui/button.tsx";

export interface CommentFormProps {
  readonly label: string;
  /** Whose people the text can mention; null for a text in no project. */
  readonly project: string | null;
  /** The draft, kept outside the form so that it can outlast it. */
  readonly value: string;
  readonly submitLabel: string;
  readonly placeholder?: string;
  /** Small text beside the buttons. */
  readonly hint?: string | undefined;
  /** While another write is running: this text can be written, and not sent. */
  readonly busy?: boolean;
  /** While this text is being sent, or may not be. It keeps the focus. */
  readonly readOnly: boolean;
  /** Why the last attempt failed. */
  readonly notice?: string | null;
  readonly focusOnOpen?: boolean;
  readonly onChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onCancel?: (() => void) | undefined;
  /** False while it is not known how a save went. */
  readonly canCancel?: boolean;
}

/** A comment, a reply or an edit: a labelled text box with its buttons. */
export function CommentForm({
  label,
  project,
  value,
  submitLabel,
  placeholder = "",
  hint,
  busy = false,
  readOnly,
  notice,
  focusOnOpen = false,
  onChange,
  onSubmit,
  onCancel,
  canCancel = true,
}: CommentFormProps) {
  const id = useId();
  const blocked = busy || readOnly || value.trim() === "";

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
        placeholder={placeholder}
        value={value}
        readOnly={readOnly}
        onChange={onChange}
        className="min-h-20"
      />
      {notice ? (
        <p role="alert" className="text-sm text-danger">
          {notice}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {hint === undefined ? null : (
          <p className="mr-auto text-xs text-muted-foreground">{hint}</p>
        )}
        {onCancel === undefined ? null : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!canCancel}
            onClick={onCancel}
          >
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
