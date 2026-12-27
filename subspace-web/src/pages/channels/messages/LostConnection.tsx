import { useLayoutEffect, useRef } from "react";

import { Button } from "@/components/ui/button.tsx";

export interface LostConnectionProps {
  readonly fleetName: string;
  readonly reason: string;
  readonly onRetry: () => void;
}

const scrolling = '[tabindex="0"]';

/**
 * What to focus in place of a notice: the message box beside it, else the
 * messages, which in Comms are around it.
 */
function besideNotice(notice: Element) {
  const column = notice.closest('[role="status"]')?.parentElement;

  return (
    column?.querySelector<HTMLElement>("textarea") ??
    notice.closest<HTMLElement>(scrolling) ??
    column?.querySelector<HTMLElement>(scrolling)
  );
}

/** The one steady notice from the loss of a connection until the next works. */
export function LostConnection({
  fleetName,
  reason,
  onRetry,
}: LostConnectionProps) {
  const notice = useRef<HTMLDivElement>(null);

  // Runs just before the notice leaves the page, while it still has the focus.
  useLayoutEffect(() => {
    const element = notice.current;

    return () => {
      if (element?.contains(document.activeElement))
        besideNotice(element)?.focus();
    };
  }, []);

  return (
    <div
      ref={notice}
      className="flex flex-col items-start gap-1 border-b border-line px-4 py-3 md:px-5"
    >
      <p className="font-medium wrap-anywhere text-warning">
        {`Reconnecting to ${fleetName}`}
      </p>
      <p className="wrap-anywhere">{reason}</p>
      <p>
        Messages you can already see stay here. Anything you missed loads when
        the connection is back.
      </p>
      <p className="text-muted-foreground">
        Status still updates, because it does not use the chat connection.
      </p>
      <Button
        variant="outline"
        size="sm"
        className="mt-1 max-md:h-11"
        onClick={onRetry}
      >
        Try again
      </Button>
    </div>
  );
}
