import { useEffect, useRef } from "react";

import { Button } from "@/components/ui/button.tsx";

export interface DiscardFooterProps {
  readonly onKeep: () => void;
  readonly onDiscard: () => void;
}

/** The drawer's footer while it asks whether to drop an unsaved draft. */
export function DiscardFooter({ onKeep, onDiscard }: DiscardFooterProps) {
  const keep = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    keep.current?.focus();
  }, []);

  return (
    <div className="flex w-full flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-end">
      <p role="alert" className="text-[13px] text-strong sm:mr-auto">
        Discard this decision? What you entered is lost.
      </p>
      <Button ref={keep} size="sm" variant="ghost" onClick={onKeep}>
        Keep editing
      </Button>
      <Button size="sm" variant="destructive" onClick={onDiscard}>
        Discard
      </Button>
    </div>
  );
}
