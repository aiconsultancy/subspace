import { useId, useLayoutEffect, useRef } from "react";

import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";

import { levels, maxModelLength, maxModels, validModelName } from "./policy.ts";

import type { ModelRow } from "./policy.ts";

export function ModelRows({
  rows: values,
  showActions,
  onChange,
}: {
  readonly rows: readonly ModelRow[];
  readonly showActions: boolean;
  readonly onChange: (rows: ModelRow[]) => void;
}) {
  const prefix = useId();
  const nextId = useRef(0);
  const focus = useRef<string | null>(null);
  const addId = `${prefix}-add`;

  // Identical model requirements are valid. Capture each initial row's key
  // with the first edit and carry it through subsequent moves and removals.
  const rows = values.map((row, index) => ({
    ...row,
    rowId: row.rowId ?? `${prefix}-model-${index}`,
  }));

  useLayoutEffect(() => {
    if (focus.current === null) return;
    document.querySelector<HTMLElement>(`[id="${focus.current}"]`)?.focus();
    focus.current = null;
  });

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
        const id = row.rowId;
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
            {showActions ? (
              <div className="flex gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Move model ${number} up`}
                  disabled={index === 0}
                  onClick={() => {
                    focus.current = id;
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
                    focus.current =
                      rows[index + 1]?.rowId ?? rows[index - 1]?.rowId ?? addId;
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
      {showActions ? (
        <Button
          size="sm"
          variant="outline"
          id={addId}
          className="self-start"
          disabled={rows.length >= maxModels}
          onClick={() => {
            nextId.current += 1;
            const rowId = `${prefix}-draft-${nextId.current}`;
            focus.current = rowId;
            onChange([...rows, { rowId, model: "", reasoning: null }]);
          }}
        >
          Add model
        </Button>
      ) : null}
    </div>
  );
}
