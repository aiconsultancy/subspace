import { useEffect, useEffectEvent } from "react";

import { Input } from "@/components/ui/input.tsx";
import { Button } from "@/components/ui/button.tsx";

import { useFocusKey } from "./use-focus-key.ts";

export interface DateControlProps {
  /** "YYYY-MM-DD", or "" for none. */
  readonly value: string;
  readonly saving: boolean;
  readonly focusKey: number;
  readonly describedBy: string | undefined;
  readonly onDraft: (value: string) => void;
  readonly onCommit: (value: string) => void;
}

/** A date input, and Clear when a date is set. */
export function DateControl({
  value,
  saving,
  focusKey,
  describedBy,
  onDraft,
  onCommit,
}: DateControlProps) {
  const input = useFocusKey<HTMLInputElement>(focusKey);
  const accept = useEffectEvent(onCommit);

  // Chromium previews days with input events. It sends a change
  // on acceptance, which React can fold into the earlier input. Listen for
  // that final event only after a preview from an open picker. Browsers
  // without :open fall back to Enter or blur for every date.
  useEffect(() => {
    const element = input.current;

    if (
      !element ||
      !("CSS" in globalThis) ||
      !("supports" in CSS) ||
      !CSS.supports("selector(:open)")
    )
      return;
    let preview: string | null = null;

    const record = () => {
      preview = element.matches(":open") ? element.value : null;
    };

    const commit = () => {
      const picked = preview;
      preview = null;

      if (
        picked !== element.value ||
        !element.validity.valid ||
        element.matches(":open")
      )
        return;
      accept(picked);
    };

    element.addEventListener("input", record);
    element.addEventListener("change", commit);

    return () => {
      element.removeEventListener("input", record);
      element.removeEventListener("change", commit);
    };
  }, [input]);

  return (
    <div className="grid gap-1">
      <Input
        ref={input}
        type="date"
        aria-label="Due date"
        value={value}
        readOnly={saving}
        aria-invalid={describedBy === undefined ? undefined : true}
        aria-describedby={describedBy}
        onChange={(event) => {
          // Typing can produce valid intermediate dates without key events.
          onDraft(event.currentTarget.value);
        }}
        onBlur={(event) => {
          if (!saving && event.currentTarget.validity.valid)
            onCommit(event.currentTarget.value);
        }}
      />
      {value === "" ? null : (
        <Button
          variant="ghost"
          size="sm"
          aria-label="Clear due date"
          type="button"
          disabled={saving}
          onMouseDown={(event) => {
            // Clear replaces the typed draft before blur can commit it.
            event.preventDefault();
          }}
          onClick={() => {
            input.current?.focus();
            onCommit("");
          }}
        >
          Clear
        </Button>
      )}
    </div>
  );
}
