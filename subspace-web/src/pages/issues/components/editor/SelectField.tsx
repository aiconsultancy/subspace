import { FormField } from "@/components/patterns/FormField.tsx";
import { NativeSelect } from "@/components/ui/native-select.tsx";

import type { EditorErrors, EditorField } from "./editor-model.ts";
import type { Register } from "./editor-types.ts";
import type { Choice } from "@/integrations/issues/choices.ts";

export interface SelectFieldProps {
  readonly field: EditorField;
  readonly label: string;
  readonly value: string;
  readonly choices: readonly Choice[];
  readonly errors: EditorErrors;
  readonly register: Register;
  readonly onChange: (value: string) => void;
}

/** A labelled select in the drawer. */
export function SelectField({
  field,
  label,
  value,
  choices,
  errors,
  register,
  onChange,
}: SelectFieldProps) {
  const id = `issue-editor-${field}`;
  const error = errors[field];

  return (
    <FormField id={id} label={label} error={error}>
      <NativeSelect
        id={id}
        ref={register(field)}
        value={value}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className="w-full"
      >
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.name}
          </option>
        ))}
      </NativeSelect>
    </FormField>
  );
}
