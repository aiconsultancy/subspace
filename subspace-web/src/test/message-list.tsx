import { screen } from "@testing-library/react";

import { MessageList } from "@/pages/channels/messages/MessageList.tsx";

import { showConversation } from "./show-conversation.tsx";

import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { ChatRecord } from "@/mocks/irc-server.ts";
import type { OpenedConversation } from "./chat.ts";

export const minute = 60_000;

/** When the first of `messages` was sent. */
export const start = Date.now() - 1000 * minute;

/** So many messages, a minute apart: `Message 1`, `Message 2` and so on. */
export const messages = (count: number, more: Partial<ChatRecord> = {}) =>
  Array.from({ length: count }, (_, index) => ({
    nick: "example-rowan",
    text: `Message ${index + 1}`,
    time: start + index * minute,
    ...more,
  }));

export interface ShowMessageListOptions {
  readonly path?: string;
  /** What to show in place of what the chat says. */
  readonly view?: Partial<ChannelView>;
}

/** Shows a conversation's messages, and returns their scroll area. */
export async function showMessageList(
  opened: OpenedConversation,
  { path, view }: ShowMessageListOptions = {},
) {
  await showConversation(
    opened,
    (conversation) => (
      <MessageList
        conversation={{
          ...conversation,
          view: { ...conversation.view, ...view },
        }}
      />
    ),
    path,
  );

  return screen.findByRole("region", { name: "Messages" });
}

/** The message that says `text`. */
export function messageOf(text: string) {
  const message = screen.getByText(text).closest("article");

  if (message === null) throw new Error(`"${text}" is not in a message.`);

  return message;
}

/** Where a message stands in the part of the list in view, in pixels. */
export const placeOf = (list: Element, text: string) =>
  Number(
    screen.getByText(text).closest("li")?.style.top.replace("px", "") ?? "",
  ) - list.scrollTop;
