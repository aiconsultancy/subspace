import { FormField } from "@/components/patterns/FormField.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";

import { choiceLabels, isChoice } from "./rows.ts";

import type { Row } from "./rows.ts";

/** Who does a review: Claude, GPT, both, or a model that OpenCode runs. */
export function ModelChoice({
  id,
  review,
  row,
  onChange,
}: {
  readonly id: string;
  /** The review's name as the person reads it. */
  readonly review: string;
  /** Undefined while the review is off. */
  readonly row: Row | undefined;
  readonly onChange: (values: Partial<Row>) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <NativeSelect
        id={id}
        aria-label={`Model for ${review}`}
        className="w-full"
        disabled={!row}
        value={row?.choice ?? "opus"}
        onChange={(event) => {
          if (isChoice(event.target.value))
            onChange({ choice: event.target.value });
        }}
      >
        {choiceLabels.map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </NativeSelect>
      {row?.choice === "other" ? (
        <FormField
          id={`${id}-other`}
          label={`OpenCode model for ${review}`}
          help="As provider/model. Use a comma between several."
        >
          <Input
            id={`${id}-other`}
            aria-describedby={`${id}-other-help`}
            maxLength={500}
            placeholder="provider/model"
            value={row.other}
            onChange={(event) => {
              onChange({ other: event.target.value });
            }}
          />
        </FormField>
      ) : null}
    </div>
  );
}
