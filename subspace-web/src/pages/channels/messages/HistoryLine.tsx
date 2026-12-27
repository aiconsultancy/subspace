import { Button } from "@/components/ui/button.tsx";

import type { ChannelView } from "@/lib/irc/channel-log.ts";

export interface HistoryLineProps {
  readonly view: ChannelView;
  /** Asks again for a page that did not come. */
  readonly onRetry: () => void;
}

/** What there is above the first message that is loaded. */
export function HistoryLine({
  view: { missed, older },
  onRetry,
}: HistoryLineProps) {
  switch (older) {
    case "available": {
      return null;
    }

    case "failed": {
      // What did not come belongs further down, and a notice says so.
      return missed ? null : (
        <>
          Earlier messages did not load.
          <Button
            variant="outline"
            size="xs"
            className="max-md:h-11"
            onClick={onRetry}
          >
            Try again
          </Button>
        </>
      );
    }

    case "loading": {
      return "Loading earlier messages…";
    }

    // Older ones may be gone, or be more than we hold.
    case "none": {
      return "No earlier messages";
    }
  }
}
