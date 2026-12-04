import { cn } from "cn";

import { textareaClass } from "@/pages/issues/components/fields.ts";

import { FieldError } from "./FieldError.tsx";
import { FieldShell } from "./FieldShell.tsx";
import { maxSummary, oneLine } from "./editor-model.ts";

import type { EditorErrors } from "./editor-model.ts";
import type { Register } from "./editor-types.ts";

export interface SummaryFieldProps {
  readonly value: string;
  readonly errors: EditorErrors;
  readonly register: Register;
  readonly onChange: (value: string) => void;
}

/** One line, up to 300 characters; line breaks become spaces as typed. */
export function SummaryField({
  value,
  errors,
  register,
  onChange,
}: SummaryFieldProps) {
  const id = "issue-editor-summary";
  const error = errors.summary;

  return (
    <FieldShell label="Summary" htmlFor={id}>
      <textarea
        id={id}
        ref={register("summary")}
        value={value}
        placeholder="The problem, then the change, in one or two sentences."
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={
          error === undefined ? `${id}-help` : `${id}-help ${id}-error`
        }
        onChange={(event) => {
          onChange(oneLine(event.target.value));
        }}
        className={cn(textareaClass, "min-h-16")}
      />
      <div className="flex justify-between gap-2 text-xs text-muted-foreground">
        <span id={`${id}-help`}>One line, up to 300 characters.</span>
        <span aria-hidden="true" className="tabular-nums">
          {value.length} / {maxSummary}
        </span>
      </div>
      <FieldError id={`${id}-error`} text={error} />
    </FieldShell>
  );
}
