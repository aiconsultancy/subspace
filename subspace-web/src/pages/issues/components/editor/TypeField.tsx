import { useId } from "react";

import { checkboxClass } from "@/pages/issues/components/fields.ts";

import { FieldError } from "@/components/patterns/FieldError.tsx";

import type { EditorErrors, EditorValues } from "./editor-model.ts";
import type { Register } from "./editor-types.ts";

const options = [
  { value: "issue", label: "Issue" },
  {
    value: "tracker",
    label: "Tracker: groups sub-issues, and its state follows them",
  },
] as const;

export interface TypeFieldProps {
  readonly value: EditorValues["type"];
  readonly errors: EditorErrors;
  readonly register: Register;
  readonly onChange: (type: EditorValues["type"]) => void;
}

/** Issue or tracker, as radios. */
export function TypeField({
  value,
  errors,
  register,
  onChange,
}: TypeFieldProps) {
  const name = useId();

  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-[13px] font-semibold text-foreground">
        Type
      </legend>
      {options.map((option, index) => (
        <label key={option.value} className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name={name}
            ref={index === 0 ? register("type") : undefined}
            value={option.value}
            checked={value === option.value}
            onChange={() => {
              onChange(option.value);
            }}
            className={checkboxClass}
          />
          {option.label}
        </label>
      ))}
      <FieldError id={`${name}-error`}>{errors.type}</FieldError>
    </fieldset>
  );
}
