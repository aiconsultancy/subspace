import { NativeSelect } from "@/components/ui/native-select.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { evidenceKinds } from "@/pages/decisions/log-decision.ts";

import { FormField } from "@/components/patterns/FormField.tsx";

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
      <legend className="mb-1.5 text-[13px] font-semibold text-strong">
        Evidence
      </legend>
      <div className="grid grid-cols-1 gap-3.5 min-[521px]:grid-cols-2">
        <FormField
          id="log-evidence-kind"
          label="Where it was decided"
          error={errors.evidenceKind}
        >
          <NativeSelect
            id="log-evidence-kind"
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
          </NativeSelect>
        </FormField>
        <FormField
          id="log-evidence-ref"
          label="Link or reference"
          error={errors.evidenceReference}
        >
          <Input
            id="log-evidence-ref"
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
        </FormField>
      </div>
      <FormField id="log-evidence-excerpt" label="Excerpt (optional)">
        <Textarea
          id="log-evidence-excerpt"
          rows={2}
          value={values.evidenceExcerpt}
          readOnly={disabled}
          onChange={(event) => {
            edit.text("evidenceExcerpt", event.target.value);
          }}
        />
      </FormField>
    </fieldset>
  );
}
