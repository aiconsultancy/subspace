import { FormField } from "@/components/patterns/FormField.tsx";
import { Input } from "@/components/ui/input.tsx";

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
    <FormField id={id} label="Title" error={error}>
      <Input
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
      />
    </FormField>
  );
}
