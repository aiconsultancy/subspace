import { Button } from "@/components/ui/button.tsx";

import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { Conversation } from "./conversation.ts";

export interface MissingMessageProps {
  readonly conversation: Conversation;
  readonly onLoad: () => void;
}

const notes: Readonly<Record<ChannelView["older"], string>> = {
  available: "Replies to an earlier message.",
  loading: "Loading earlier messages…",
  failed: "Earlier messages did not load.",
  none: "Replies to an earlier message, which is no longer kept.",
};

/** In place of a thread's first message, while that is not loaded. */
export function MissingMessage({
  conversation: { chat, channel, view },
  onLoad,
}: MissingMessageProps) {
  const { older, joined } = view;

  return (
    <div className="flex flex-col items-start gap-2 text-muted-foreground">
      <p>{notes[older]}</p>
      {older === "available" || older === "failed" ? (
        <Button
          variant="outline"
          size="sm"
          className="max-md:h-11"
          disabled={!joined}
          onClick={() => {
            chat.loadOlder(channel.name);
            onLoad();
          }}
        >
          {older === "failed" ? "Try again" : "Load earlier messages"}
        </Button>
      ) : null}
    </div>
  );
}
