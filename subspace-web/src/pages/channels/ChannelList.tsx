import { cn } from "cn";
import { useRef } from "react";

import { countComms } from "./comms-count.ts";
import { CommsLink } from "./CommsLink.tsx";
import { FleetGroup } from "./FleetGroup.tsx";
import { useChannels } from "./use-channels.ts";
import { useCommsMessages, useReadStart } from "./use-comms.ts";
import { useReturnFocus } from "./use-return-focus.ts";

/** Every channel the person can open, by fleet, with what each needs from them. */
export function ChannelList({ className }: { readonly className?: string }) {
  const { connected = [], listed = [], requests, filter } = useChannels();

  const list = useRef<HTMLElement>(null);
  const messages = useCommsMessages(listed);

  useReadStart(connected);
  useReturnFocus(list);

  return (
    <nav
      ref={list}
      aria-label="Channels"
      className={cn(
        "relative flex min-h-0 flex-col gap-0.5 overflow-y-auto border-line px-2 py-3 *:shrink-0 max-md:px-3 split:border-r",
        className,
      )}
    >
      {listed.length === 0 && !filter.pending ? (
        <p className="p-2 text-sm text-muted-foreground">
          {filter.error
            ? "Initiative unavailable."
            : "No channels in this initiative."}
        </p>
      ) : null}
      <CommsLink count={countComms(requests.length, messages)} />
      {listed.map((fleet) => (
        <FleetGroup
          key={fleet.id}
          fleet={fleet}
          messages={messages.filter((message) => message.fleet.id === fleet.id)}
        />
      ))}
    </nav>
  );
}
