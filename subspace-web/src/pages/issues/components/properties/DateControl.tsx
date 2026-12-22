import { useRef } from "react";

import { Input } from "@/components/ui/input.tsx";
import { Button } from "@/components/ui/button.tsx";

import { useFocusKey } from "./use-focus-key.ts";

export interface DateControlProps {
  /** "YYYY-MM-DD", or "" for none. */
  readonly value: string;
  readonly disabled: boolean;
  readonly focusKey: number;
  readonly describedBy: string | undefined;
  readonly onChange: (value: string, defer?: boolean) => void;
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
  // A native date input can emit valid intermediate dates as each segment
  // is typed. Only a picker selection or Clear commits immediately.
  const typing = useRef(false);

  return (
    <div className="grid gap-1">
      <Input
        ref={input}
        type="date"
        aria-label="Due date"
        value={value}
        disabled={disabled}
        aria-invalid={describedBy === undefined ? undefined : true}
        aria-describedby={describedBy}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.currentTarget.reportValidity()) {
            event.preventDefault();
            event.stopPropagation();
          }

          if (event.key === "F4" || event.altKey) typing.current = false;
          else if (
            /^(?:\d|ArrowUp|ArrowDown|Backspace|Delete)$/u.test(event.key)
          )
            typing.current = true;
        }}
        onPointerDown={() => {
          typing.current = false;
        }}
        onChange={(event) => {
          const { value: date, validity } = event.currentTarget;
          onChange(date, typing.current || !validity.valid);
        }}
        onBlur={(event) => {
          if (typing.current && event.currentTarget.validity.valid)
            onChange(event.currentTarget.value);
        }}
      />
      {value === "" ? null : (
        <Button
          variant="ghost"
          size="sm"
          aria-label="Clear due date"
          disabled={disabled}
          onMouseDown={(event) => {
            // Clear replaces the typed draft before blur can commit it.
            event.preventDefault();
          }}
          onClick={() => {
            onChange("");
            typing.current = false;
          }}
        >
          Clear
        </Button>
      )}
    </div>
  );
}
