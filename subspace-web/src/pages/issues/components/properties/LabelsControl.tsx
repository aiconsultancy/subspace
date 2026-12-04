import { LabelTag } from "@/components/patterns/LabelTag.tsx";
import { checkboxClass } from "@/pages/issues/components/fields.ts";

import { useFocusKey } from "./use-focus-key.ts";

import type { PropertyChoices } from "./use-property-choices.ts";
import type { Label } from "@/integrations/issues/types.ts";

export interface LabelsControlProps {
  readonly catalogue: PropertyChoices["labels"];
  /** The issue's labels, kept when the catalogue no longer lists them. */
  readonly issueLabels: readonly Label[];
  readonly value: readonly string[];
  readonly disabled: boolean;
  readonly focusKey: number;
  readonly describedBy: string | undefined;
  readonly onChange: (labelIds: readonly string[]) => void;
}

function noteFor(
  catalogue: PropertyChoices["labels"],
  shown: number,
): string | null {
  if (catalogue.isError)
    return "The label list did not load. Discard, then edit the labels again to retry.";

  if (catalogue.data === undefined)
    return shown === 0 ? "Loading labels…" : null;

  return shown === 0 ? "There are no labels yet." : null;
}

/** A checkbox per label: the catalogue's, then the issue's that it lacks. */
export function LabelsControl({
  catalogue,
  issueLabels,
  value,
  disabled,
  focusKey,
  describedBy,
  onChange,
}: LabelsControlProps) {
  const first = useFocusKey<HTMLInputElement>(focusKey);
  const listed = catalogue.data ?? [];
  const ids = new Set(listed.map((label) => label.id));

  const labels = [
    ...listed,
    ...issueLabels.filter((label) => !ids.has(label.id)),
  ];

  const note = noteFor(catalogue, labels.length);

  return (
    <fieldset
      aria-describedby={describedBy}
      className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0"
    >
      <legend className="sr-only">Labels</legend>
      <ul className="flex max-h-45 flex-wrap gap-x-3 gap-y-1.5 overflow-y-auto">
        {labels.map((label, index) => (
          <li key={label.id}>
            <label className="flex items-center gap-1.5">
              <input
                ref={index === 0 ? first : undefined}
                type="checkbox"
                checked={value.includes(label.id)}
                disabled={disabled}
                onChange={(event) => {
                  onChange(
                    (event.target.checked
                      ? [...value, label.id]
                      : value.filter((id) => id !== label.id)
                    ).toSorted(),
                  );
                }}
                className={checkboxClass}
              />
              <LabelTag name={label.name} colour={label.color} />
            </label>
          </li>
        ))}
      </ul>
      {note === null ? null : (
        <p className="text-xs text-muted-foreground">{note}</p>
      )}
    </fieldset>
  );
}
