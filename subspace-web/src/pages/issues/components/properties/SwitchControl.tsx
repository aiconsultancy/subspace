import { cn } from "cn";

import { useFocusKey } from "./use-focus-key.ts";

export interface SwitchControlProps {
  readonly label: string;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly focusKey: number;
  readonly describedBy: string | undefined;
  readonly onChange: (value: boolean) => void;
}

/** An on/off switch: a checkbox with the switch role and a track. */
export function SwitchControl({
  label,
  value,
  disabled,
  focusKey,
  describedBy,
  onChange,
}: SwitchControlProps) {
  const input = useFocusKey<HTMLInputElement>(focusKey);

  return (
    <label className="inline-flex items-center gap-2">
      <span className="relative inline-flex">
        <input
          ref={input}
          type="checkbox"
          role="switch"
          aria-checked={value}
          checked={value}
          disabled={disabled}
          aria-invalid={describedBy === undefined ? undefined : true}
          aria-describedby={describedBy}
          onChange={(event) => {
            onChange(event.target.checked);
          }}
          className="peer absolute inset-0 size-full cursor-pointer opacity-0"
        />
        <span
          aria-hidden="true"
          className={cn(
            "h-5 w-9 rounded-full border border-line transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring peer-focus-visible:outline-solid",
            value ? "bg-primary" : "bg-hair",
          )}
        />
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute top-0.5 left-0.5 size-4 rounded-full bg-background shadow-sm transition-transform",
            value && "translate-x-4",
          )}
        />
      </span>
      {label}
    </label>
  );
}
