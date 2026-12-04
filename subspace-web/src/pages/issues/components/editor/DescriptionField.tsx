import { FormField } from "@/components/patterns/FormField.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";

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
    <FormField id={id} label="Description" error={error}>
      <Textarea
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
        className="min-h-35"
      />
      <span id={`${id}-help`} className="text-xs text-muted-foreground">
        Markdown, as in Subspace Desktop.
      </span>
    </FormField>
  );
}
