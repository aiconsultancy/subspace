import { useChatStatus } from "@/integrations/chat/use-chats.ts";

import { LostConnection } from "./LostConnection.tsx";

import type { ChatClient } from "@/lib/irc/chat-client.ts";

export interface ConnectionNoticeProps {
  readonly fleetName: string;
  readonly chat: ChatClient;
  /** The notice goes while it has the focus, which something else has to take. */
  readonly onLeave: () => void;
}

/**
 * Says that a fleet's chat has lost its connection; nothing while it works,
 * or is being made for the first time. The status element stays in the page,
 * so that the notice is announced.
 */
export function ConnectionNotice({
  fleetName,
  chat,
  onLeave,
}: ConnectionNoticeProps) {
  const status = useChatStatus(chat);

  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- `output` may not hold paragraphs.
    <div role="status" className="shrink-0 empty:hidden">
      {status?.state === "offline" ? (
        <LostConnection
          fleetName={fleetName}
          reason={status.reason}
          onRetry={() => {
            chat.checkNow();
          }}
          onLeave={onLeave}
        />
      ) : null}
    </div>
  );
}
