/** A real chat client on a stand-in server, for tests of what shows a chat. */
import { expect, vi } from "vitest";

import { ChatClient } from "@/lib/irc/chat-client.ts";
import { chatReader } from "@/mocks/fixtures/chat.ts";
import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { FakeIrcServer } from "@/mocks/irc-server.ts";
import { fleetChannels } from "@/pages/channels/channels.ts";

import type { LineEvents, OpenLines } from "@/lib/irc/lines-transport.ts";
import type { ChatRecord, RefuseMessage } from "@/mocks/irc-server.ts";
import type { Conversation } from "@/pages/channels/messages/conversation.ts";

/** The person whose chat it is, as the mock API has them. */
export { chatReader as reader };

/** A way to a stand-in server that a test can cut and mend. */
function lineTo(server: FakeIrcServer, refuse?: RefuseMessage) {
  const opened = new Set<LineEvents>();
  let isCut = false;

  const open: OpenLines = (_address, events) => {
    const connection = server.connect((line) => {
      queueMicrotask(() => {
        if (opened.has(events)) events.onLine(line);
      });
    }, refuse);

    opened.add(events);
    queueMicrotask(() => {
      if (isCut) events.onClose();
      else events.onOpen();
    });

    return {
      send: connection.receive,
      close: () => {
        opened.delete(events);
        connection.close();
      },
    };
  };

  return {
    open,
    cut: () => {
      isCut = true;

      for (const events of opened) {
        opened.delete(events);
        events.onClose();
      }
    },
    mend: () => {
      isCut = false;
    },
  };
}

export interface OpenedConversation {
  readonly server: FakeIrcServer;
  readonly chat: ChatClient;
  /** The conversation as it is now, for the component under test. */
  readonly read: () => Conversation;
  /** Someone says something in the channel, now unless `time` is given. */
  readonly say: (
    nick: string,
    text: string,
    more?: Partial<ChatRecord>,
  ) => string;
  readonly cut: () => void;
  readonly mend: () => void;
}

/**
 * Opens the example fleet's Starbase for Ada Kim, with what was said before.
 * Close `chat` after the test. One that is not started has nothing to show
 * until the test calls `chat.start`.
 */
export async function openConversation(
  before: readonly (Pick<ChatRecord, "nick" | "text" | "time"> &
    Partial<ChatRecord>)[] = [],
  {
    canMessage = true,
    isStarted = true,
    refuse,
  }: {
    readonly canMessage?: boolean;
    readonly isStarted?: boolean;
    /** Why the server refuses what Ada says; it passes it on without this. */
    readonly refuse?: RefuseMessage;
  } = {},
): Promise<OpenedConversation> {
  const fleet = fleetChannels(exampleFleet, canMessage);
  const channel = fleet.starbase;
  const server = new FakeIrcServer();
  const line = lineTo(server, refuse);

  server.openChannel(
    channel.name,
    "Work in progress",
    fleet.officers.map(({ nick }) => nick),
  );

  const say: OpenedConversation["say"] = (nick, text, more = {}) =>
    server.say({
      channel: channel.name,
      nick,
      command: "PRIVMSG",
      text,
      tags: {},
      time: Date.now(),
      ...more,
    });

  for (const { nick, text, ...more } of before) say(nick, text, more);

  const chat = new ChatClient({
    address: "wss://example.chat.example.test/irc",
    channels: [channel.name],
    open: line.open,
    getCredential: async () => ({
      account: chatReader,
      password: server.issuePassword(chatReader),
    }),
  });

  const read = () => {
    const view = chat.getChannel(channel.name);

    if (view === null) throw new Error("The chat does not follow the channel.");

    return { fleet, channel, chat, view };
  };

  if (isStarted) {
    chat.start();
    await vi.waitFor(() => {
      expect(read().view).toMatchObject({ joined: true });
      expect(read().view.older).not.toBe("loading");
    });
  }

  return { server, chat, read, say, cut: line.cut, mend: line.mend };
}
