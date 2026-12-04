import { cn } from "cn";

import { textareaClass } from "@/pages/issues/components/fields.ts";

import { FieldError } from "./FieldError.tsx";
import { FieldShell } from "./FieldShell.tsx";

import type { EditorErrors } from "./editor-model.ts";
import type { Register } from "./editor-types.ts";

export interface DescriptionFieldProps {
  readonly value: string;
  readonly errors: EditorErrors;
  readonly register: Register;
  readonly onChange: (value: string) => void;
}

/** The Markdown description. */
export function DescriptionField({
  value,
  errors,
  register,
  onChange,
}: DescriptionFieldProps) {
  const id = "issue-editor-description";
  const error = errors.description;

  return (
    <FieldShell label="Description" htmlFor={id}>
      <textarea
        id={id}
        ref={register("description")}
        value={value}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={
          error === undefined ? `${id}-help` : `${id}-help ${id}-error`
        }
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className={cn(textareaClass, "min-h-35")}
      />
      <span id={`${id}-help`} className="text-xs text-muted-foreground">
        Markdown, as in Subspace Desktop.
      </span>
      <FieldError id={`${id}-error`} text={error} />
    </FieldShell>
  );
}
