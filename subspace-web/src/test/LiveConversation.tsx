import { useMemo } from "react";

import {
  useChannelView,
  useChatStatus,
} from "@/integrations/chat/use-chats.ts";

import type { ReactNode } from "react";
import type { Conversation } from "@/pages/channels/messages/conversation.ts";
import type { OpenedConversation } from "./chat.ts";

export interface LiveConversationProps {
  readonly opened: OpenedConversation;
  readonly children: (conversation: Conversation) => ReactNode;
}

/**
 * Shows a conversation, again whenever it changes, and nothing once its chat
 * is closed, as the page does.
 */
export function LiveConversation({ opened, children }: LiveConversationProps) {
  const { fleet, channel, chat } = useMemo(() => opened.read(), [opened]);
  const view = useChannelView(chat, channel.name);

  useChatStatus(chat);

  return view === null ? null : children({ fleet, channel, chat, view });
}
