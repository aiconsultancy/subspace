import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useReadRecord } from "@/integrations/chat/read-record.ts";

import type { FleetMessage } from "./use-comms.ts";

/** Marks the messages in Comms as seen; the channels they are in stay as unread as they were. */
export function MarkAllRead({
  messages,
}: {
  readonly messages: readonly FleetMessage[];
}) {
  const record = useReadRecord();
  const unread = messages.filter((message) => message.unread);

  return (
    <Button
      variant="outline"
      size="sm"
      // A disabled button would lose the focus as soon as it has done its work.
      aria-disabled={unread.length === 0}
      onClick={() => {
        record.see(
          unread.map(({ fleet, channel, line }) => ({
            fleet,
            channel,
            lines: [line],
          })),
        );
      }}
      className="aria-disabled:opacity-50 max-md:h-11"
    >
      <Icon name="check" />
      Mark all read
    </Button>
  );
}
