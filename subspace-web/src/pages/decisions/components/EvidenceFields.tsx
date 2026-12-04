import {
  describedBy,
  inputClass,
  invalidWith,
  labelClass,
  textareaClass,
} from "@/pages/decisions/field-styles.ts";
import { evidenceKinds } from "@/pages/decisions/log-decision.ts";

import { Field } from "./Field.tsx";

import type { LogFieldsProps } from "@/pages/decisions/log-decision.ts";

/** Where a decision was made, a link or reference to check it, and an excerpt. */
export function EvidenceFields({
  values,
  edit,
  errors,
  disabled,
}: LogFieldsProps) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-3.5">
      <legend className={`${labelClass} mb-1.5`}>Evidence</legend>
      <div className="grid grid-cols-1 gap-3.5 min-[521px]:grid-cols-2">
        <Field
          id="log-evidence-kind"
          label="Where it was decided"
          error={errors.evidenceKind}
        >
          <select
            id="log-evidence-kind"
            className={inputClass}
            value={values.evidenceKind}
            disabled={disabled}
            aria-invalid={invalidWith(errors.evidenceKind)}
            aria-describedby={describedBy(
              errors.evidenceKind !== undefined && "log-evidence-kind-error",
            )}
            onChange={(event) => {
              const kind = evidenceKinds.find(
                (entry) => entry.id === event.target.value,
              );

              if (kind) edit.kind(kind.id);
            }}
          >
            {evidenceKinds.map((kind) => (
              <option key={kind.id} value={kind.id}>
                {kind.label}
              </option>
            ))}
          </select>
        </Field>
        <Field
          id="log-evidence-ref"
          label="Link or reference"
          error={errors.evidenceReference}
        >
          <input
            id="log-evidence-ref"
            className={inputClass}
            placeholder="A link, or the meeting’s name and date"
            value={values.evidenceReference}
            readOnly={disabled}
            aria-required="true"
            aria-invalid={invalidWith(errors.evidenceReference)}
            aria-describedby={describedBy(
              errors.evidenceReference !== undefined &&
                "log-evidence-ref-error",
            )}
            onChange={(event) => {
              edit.text(
                "evidenceReference",
                event.target.value,
                "evidenceReference",
              );
            }}
          />
        </Field>
      </div>
      <Field id="log-evidence-excerpt" label="Excerpt (optional)">
        <textarea
          id="log-evidence-excerpt"
          rows={2}
          className={textareaClass}
          value={values.evidenceExcerpt}
          readOnly={disabled}
          onChange={(event) => {
            edit.text("evidenceExcerpt", event.target.value);
          }}
        />
      </Field>
    </fieldset>
  );
}
