import { cn } from "cn";

import { selectClass } from "@/pages/issues/components/fields.ts";

import { useFocusKey } from "./use-focus-key.ts";

import type { Choice } from "@/integrations/issues/choices.ts";

export interface SelectControlProps {
  readonly label: string;
  readonly value: string;
  readonly choices: readonly Choice[];
  readonly disabled: boolean;
  /** Focus again when this changes (after a failed save). */
  readonly focusKey: number;
  readonly describedBy: string | undefined;
  readonly onChange: (value: string) => void;
}

/** A select with a visually hidden label. */
export function SelectControl({
  label,
  value,
  choices,
  disabled,
  focusKey,
  describedBy,
  onChange,
}: SelectControlProps) {
  const select = useFocusKey<HTMLSelectElement>(focusKey);

  return (
    <select
      ref={select}
      aria-label={label}
      value={value}
      disabled={disabled}
      aria-invalid={describedBy === undefined ? undefined : true}
      aria-describedby={describedBy}
      onChange={(event) => {
        onChange(event.target.value);
      }}
      className={cn(selectClass, "w-full")}
    >
      {choices.map((choice) => (
        <option key={choice.id} value={choice.id}>
          {choice.name}
        </option>
      ))}
    </select>
  );
}
