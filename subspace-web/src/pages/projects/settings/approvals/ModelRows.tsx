import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";

import { levels, maxModelLength, maxModels, validModelName } from "./policy.ts";

import type { ModelRow } from "./policy.ts";

export function ModelRows({
  rows,
  editable,
  onChange,
}: {
  readonly rows: readonly ModelRow[];
  readonly editable: boolean;
  readonly onChange: (rows: ModelRow[]) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="font-semibold">Model reviews</h3>
      <p className="text-sm text-muted-foreground">
        Each row requires a separate review, in the order shown.
      </p>
      {rows.length === 0 ? (
        <p className="text-sm">No model reviews required.</p>
      ) : null}
      {rows.map((row, index) => {
        const number = String(index + 1);
        const id = `model-${number}`;
        const valid = validModelName(row.model);

        return (
          <div
            key={id}
            className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,0.7fr)_auto]"
          >
            <FormField
              id={id}
              label={`Model ${number}`}
              error={valid ? null : "Enter a model name."}
            >
              <Input
                id={id}
                maxLength={maxModelLength}
                readOnly={!editable}
                aria-invalid={!valid}
                aria-describedby={valid ? undefined : `${id}-error`}
                value={row.model}
                onChange={(event) => {
                  onChange(
                    rows.with(index, { ...row, model: event.target.value }),
                  );
                }}
              />
            </FormField>
            <FormField id={`${id}-reasoning`} label={`Reasoning ${number}`}>
              <NativeSelect
                id={`${id}-reasoning`}
                disabled={!editable}
                value={row.reasoning ?? ""}
                onChange={(event) => {
                  const reasoning =
                    levels.find((level) => level === event.target.value) ??
                    null;

                  onChange(rows.with(index, { ...row, reasoning }));
                }}
              >
                <option value="">Any level</option>
                {levels.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </NativeSelect>
            </FormField>
            {editable ? (
              <div className="flex gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Move model ${number} up`}
                  disabled={index === 0}
                  onClick={() => {
                    onChange(
                      rows.toSpliced(index, 1).toSpliced(index - 1, 0, row),
                    );
                  }}
                >
                  Up
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove model ${number}`}
                  onClick={() => {
                    onChange(rows.toSpliced(index, 1));
                  }}
                >
                  Remove
                </Button>
              </div>
            ) : null}
          </div>
        );
      })}
      {editable ? (
        <Button
          size="sm"
          variant="outline"
          className="self-start"
          disabled={rows.length >= maxModels}
          onClick={() => {
            onChange([...rows, { model: "", reasoning: null }]);
          }}
        >
          Add model
        </Button>
      ) : null}
    </div>
  );
}
