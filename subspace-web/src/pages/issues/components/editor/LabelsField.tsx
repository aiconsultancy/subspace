import { LabelTag } from "@/components/patterns/LabelTag.tsx";
import { checkboxClass } from "@/pages/issues/components/fields.ts";

import { FieldError } from "@/components/patterns/FieldError.tsx";

import type { EditorErrors } from "./editor-model.ts";
import type { Register } from "./editor-types.ts";
import type { Label } from "@/integrations/issues/types.ts";

export interface LabelsFieldProps {
  readonly labels: readonly Label[];
  readonly value: readonly string[];
  readonly errors: EditorErrors;
  readonly register: Register;
  readonly onChange: (labelIds: readonly string[]) => void;
}

/**
 * A checkbox per catalogue label, in a scrolling wrap list. An archived
 * label the issue still carries is marked, and can only be removed.
 */
export function LabelsField({
  labels,
  value,
  errors,
  register,
  onChange,
}: LabelsFieldProps) {
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-[13px] font-semibold text-foreground">
        Labels
      </legend>
      <ul className="flex max-h-45 flex-wrap gap-x-3.5 gap-y-2 overflow-y-auto">
        {labels.map((label, index) => (
          <li key={label.id}>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                ref={index === 0 ? register("labelIds") : undefined}
                checked={value.includes(label.id)}
                onChange={(event) => {
                  onChange(
                    event.target.checked
                      ? [...value, label.id]
                      : value.filter((id) => id !== label.id),
                  );
                }}
                className={checkboxClass}
              />
              <LabelTag name={label.name} colour={label.color} />
              {label.state === "archived" ? (
                <span className="text-xs text-muted-foreground">archived</span>
              ) : null}
            </label>
          </li>
        ))}
      </ul>
      {labels.some((label) => label.state === "archived") ? (
        <p className="text-xs text-muted-foreground">
          Archived labels can’t stay when the labels change: untick them to save
          a change to the labels.
        </p>
      ) : null}
      <FieldError id="issue-editor-labels-error">{errors.labelIds}</FieldError>
    </fieldset>
  );
}
