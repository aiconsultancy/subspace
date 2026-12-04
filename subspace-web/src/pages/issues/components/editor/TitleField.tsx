import { inputClass } from "@/pages/issues/components/fields.ts";

import { FieldError } from "./FieldError.tsx";
import { FieldShell } from "./FieldShell.tsx";

import type { EditorErrors } from "./editor-model.ts";
import type { Register } from "./editor-types.ts";

export interface TitleFieldProps {
  readonly value: string;
  readonly errors: EditorErrors;
  readonly register: Register;
  readonly onChange: (value: string) => void;
}

/** The title; Enter submits the form. */
export function TitleField({
  value,
  errors,
  register,
  onChange,
}: TitleFieldProps) {
  const id = "issue-editor-title";
  const error = errors.title;

  return (
    <FieldShell label="Title" htmlFor={id}>
      <input
        id={id}
        ref={register("title")}
        type="text"
        autoComplete="off"
        value={value}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className={inputClass}
      />
      <FieldError id={`${id}-error`} text={error} />
    </FieldShell>
  );
}
