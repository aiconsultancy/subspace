import { ActivityLine } from "./ActivityLine.tsx";
import { MessageBox } from "./MessageBox.tsx";
import { ReadOnlyBox } from "./ReadOnlyBox.tsx";

import type { Conversation } from "./conversation.ts";

export interface ChannelComposerProps {
  readonly conversation: Conversation;
}

/** The box under a channel's messages, or why the person cannot write there. */
export function ChannelComposer({ conversation }: ChannelComposerProps) {
  const { canMessage } = conversation.fleet;

  return (
    <div className="@container shrink-0 border-t border-line px-3 pt-2 pb-3 md:px-5 md:pb-3.5">
      <div className="mb-1.5 flex min-h-4 justify-between gap-3 text-xs text-muted-foreground">
        <ActivityLine conversation={conversation} />
        {canMessage ? (
          <p className="@max-lg:hidden">
            Everyone in the channel can read it for 90 days. No credentials.
          </p>
        ) : null}
      </div>
      {canMessage ? (
        <MessageBox conversation={conversation} thread={null} />
      ) : (
        <ReadOnlyBox />
      )}
    </div>
  );
}
