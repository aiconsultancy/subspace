import { useChannelView } from "@/integrations/chat/use-chats.ts";

import type { ReactNode } from "react";
import type { Conversation } from "@/pages/channels/messages/conversation.ts";

export interface LiveConversationProps extends Omit<Conversation, "view"> {
  readonly children: (conversation: Conversation) => ReactNode;
}

/** Follows a test's conversation, as the channel's page does. */
export function LiveConversation({
  fleet,
  channel,
  chat,
  children,
}: LiveConversationProps) {
  const view = useChannelView(chat, channel.name);

  return view === null ? null : children({ fleet, channel, chat, view });
}
