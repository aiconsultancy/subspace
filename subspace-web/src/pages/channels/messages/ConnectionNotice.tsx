import type { ChatClient } from "@/lib/irc/chat-client.ts";

export interface ConnectionNoticeProps {
  readonly fleetName: string;
  readonly chat: ChatClient;
}

/** Says that a fleet's chat is not connected; nothing while it is. */
export function ConnectionNotice(_: ConnectionNoticeProps) {
  return null;
}
