import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input, Textarea } from "@/components/ui/input.tsx";

import { ModelChoice } from "./ModelChoice.tsx";

import type { Row } from "./rows.ts";

/** A review in the project's own words. */
export function OwnReview({
  id,
  number,
  row,
  onChange,
  onRemove,
}: {
  readonly id: string;
  readonly number: number;
  readonly row: Row;
  readonly onChange: (values: Partial<Row>) => void;
  readonly onRemove: (() => void) | undefined;
}) {
  const label = row.name.trim() || `your review ${String(number)}`;

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-line p-3">
      <div className="grid items-start gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <FormField id={`${id}-name`} label={`Name ${String(number)}`}>
          <Input
            id={`${id}-name`}
            maxLength={60}
            value={row.name}
            onChange={(event) => {
              onChange({ name: event.target.value });
            }}
          />
        </FormField>
        <div className="flex flex-col gap-1.5">
          <span
            aria-hidden="true"
            className="text-[13px] leading-snug font-semibold text-strong"
          >
            Model
          </span>
          <ModelChoice
            id={`${id}-model`}
            review={label}
            row={row}
            onChange={onChange}
          />
        </div>
      </div>
      <FormField id={`${id}-text`} label={`What to check ${String(number)}`}>
        <Textarea
          id={`${id}-text`}
          rows={5}
          maxLength={10_000}
          value={row.instructions ?? ""}
          onChange={(event) => {
            onChange({ instructions: event.target.value });
          }}
        />
      </FormField>
      {onRemove ? (
        <Button
          size="sm"
          variant="ghost"
          className="self-start"
          aria-label={`Remove ${label}`}
          onClick={onRemove}
        >
          Remove
        </Button>
      ) : null}
    </div>
  );
}
