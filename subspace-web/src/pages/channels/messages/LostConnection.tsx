import { Button } from "@/components/ui/button.tsx";

import { useFocusLeaves } from "./use-focus-leaves.ts";

export interface LostConnectionProps {
  readonly fleetName: string;
  readonly reason: string;
  readonly onRetry: () => void;
  /** It goes while it has the focus, which something else has to take. */
  readonly onLeave: () => void;
}

/** The one steady notice from the loss of a connection until the next works. */
export function LostConnection({
  fleetName,
  reason,
  onRetry,
  onLeave,
}: LostConnectionProps) {
  const notice = useFocusLeaves<HTMLDivElement>(onLeave);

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
