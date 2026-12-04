import { Input } from "@/components/ui/input.tsx";
import { Button } from "@/components/ui/button.tsx";

import { useFocusKey } from "./use-focus-key.ts";

export interface DateControlProps {
  /** "YYYY-MM-DD", or "" for none. */
  readonly value: string;
  readonly disabled: boolean;
  readonly focusKey: number;
  readonly describedBy: string | undefined;
  readonly onChange: (value: string) => void;
}

/** A date input, and Clear when a date is set. */
export function DateControl({
  value,
  disabled,
  focusKey,
  describedBy,
  onChange,
}: DateControlProps) {
  const input = useFocusKey<HTMLInputElement>(focusKey);

  return (
    <div className="flex items-center gap-2">
      <Input
        ref={input}
        type="date"
        aria-label="Due date"
        value={value}
        disabled={disabled}
        aria-invalid={describedBy === undefined ? undefined : true}
        aria-describedby={describedBy}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
      {value === "" ? null : (
        <Button
          variant="ghost"
          size="sm"
          aria-label="Clear due date"
          disabled={disabled}
          onClick={() => {
            onChange("");
            input.current?.focus();
          }}
        >
          Clear
        </Button>
      )}
    </div>
  );
}
