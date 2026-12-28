import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button.tsx";

export interface RemoveControlProps {
  readonly name: string;
  /** This person's change is saving. */
  readonly busy: boolean;
  readonly onRemove: () => void;
}

/**
 * "Remove", which asks "Remove <person>?" in place before anything is
 * sent. Keyboard focus follows: to the second "Remove", and back on Cancel.
 */
export function RemoveControl({ name, busy, onRemove }: RemoveControlProps) {
  const [asking, setAsking] = useState(false);
  const askRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);

  useEffect(() => {
    if (busy || !moveFocus.current) return;

    moveFocus.current = false;

    // Its button went or was off, unless the person has moved on.
    if (document.activeElement === document.body)
      (asking ? confirmRef : askRef).current?.focus();
  }, [asking, busy]);

  if (!asking)
    return (
      <Button
        ref={askRef}
        type="button"
        size="sm"
        variant="ghost"
        disabled={busy}
        aria-label={`Remove ${name}`}
        onClick={() => {
          moveFocus.current = true;
          setAsking(true);
        }}
      >
        Remove
      </Button>
    );

  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-1.5">
      <span className="text-[13px]">Remove {name}?</span>
      <Button
        ref={confirmRef}
        type="button"
        size="sm"
        disabled={busy}
        onKeyDown={(event) => {
          // Enter still held from the first "Remove" is not an answer.
          if (event.repeat) event.preventDefault();
        }}
        onClick={() => {
          moveFocus.current = true;
          onRemove();
        }}
      >
        Remove
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={() => {
          moveFocus.current = true;
          setAsking(false);
        }}
      >
        Cancel
      </Button>
    </span>
  );
}
