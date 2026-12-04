import { Textarea } from "@/components/ui/textarea.tsx";
import { Label } from "@/components/ui/label.tsx";
import { describedBy } from "@/components/patterns/field-aria.ts";
import { cn } from "cn";

import { notesLimit } from "@/pages/decisions/answering.ts";

import type { Ref } from "react";

export interface NotesBoxProps {
  readonly label: string;
  readonly required: boolean;
  readonly value: string;
  readonly error: string | null;
  /** The chosen option's description, which says what the notes are for. */
  readonly hintId: string | null;
  readonly saving: boolean;
  readonly onChange: (value: string) => void;
  readonly ref?: Ref<HTMLTextAreaElement>;
}

const count = new Intl.NumberFormat("en-GB");

/** The answer's notes or comment, with its error and a character counter. */
export function NotesBox({
  label,
  required,
  value,
  error,
  hintId,
  saving,
  onChange,
  ref,
}: NotesBoxProps) {
  const over = value.length > notesLimit;

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="decision-notes">{label}</Label>
      {error === null ? null : (
        <p
          id="decision-notes-error"
          role="alert"
          className="text-[13px] text-danger"
        >
          {error}
        </p>
      )}
      <Textarea
        ref={ref}
        id="decision-notes"
        rows={4}
        maxLength={notesLimit}
        value={value}
        readOnly={saving}
        aria-required={required ? true : undefined}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={describedBy(
          hintId,
          error !== null && "decision-notes-error",
          "decision-notes-count",
        )}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
      <p
        id="decision-notes-count"
        className={cn(
          "self-end text-xs tabular-nums",
          over ? "text-danger" : "text-muted-foreground",
        )}
      >
        {`${count.format(value.length)} of ${count.format(notesLimit)} characters`}
      </p>
    </div>
  );
}
