import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";

import { readableText } from "./readable-text.ts";

import type { ChannelView } from "@/lib/irc/channel-log.ts";

export interface NoMessagesProps {
  readonly view: ChannelView;
  /** Asks again for the messages that did not come. */
  readonly onRetry: () => void;
  readonly onJoin: () => void;
}

/** In place of the messages, when there are none to show: why. */
export function NoMessages({
  view: { older, refusal },
  onRetry,
  onJoin,
}: NoMessagesProps) {
  if (refusal !== null)
    return (
      <EmptyState
        level={3}
        heading="You are not in this channel"
        actions={
          <Button variant="outline" className="max-md:h-11" onClick={onJoin}>
            Join again
          </Button>
        }
      >
        {readableText(refusal)}
      </EmptyState>
    );

  if (older === "failed")
    return (
      <EmptyState
        level={3}
        heading="The messages did not load"
        actions={
          <Button variant="outline" className="max-md:h-11" onClick={onRetry}>
            Try again
          </Button>
        }
      />
    );

  if (older === "none")
    return (
      <EmptyState level={3} heading="No messages">
        Nobody has written here yet, or what they wrote is no longer kept.
      </EmptyState>
    );

  return <Skeleton count={5} label="Loading messages…" />;
}
