import { describe, expect, it, vi } from "vitest";

import { ChatClient } from "@/lib/irc/chat-client.ts";

import { fillSampleChat } from "./chat-history.ts";
import { startClock, sampleTime } from "./clock.ts";
import { chatReader, sampleChat } from "./fixtures/chat.ts";
import { FakeIrcServer } from "./irc-server.ts";

import type { LineEvents } from "@/lib/irc/lines-transport.ts";

const channels = sampleChat.map(({ channel }) => channel);

/** Opens the sample chat as Ada Kim does. */
async function openSampleChat() {
  const server = new FakeIrcServer();

  for (const channel of channels) server.openChannel(channel, "", []);

  fillSampleChat(server, channels);

  const chat = new ChatClient({
    address: "wss://example.chat.example.test/irc",
    channels,
    open: (_address, { onLine, onOpen }: LineEvents) => {
      const connection = server.connect((line) => {
        queueMicrotask(() => {
          onLine(line);
        });
      });

      queueMicrotask(onOpen);

      return { send: connection.receive, close: connection.close };
    },
    getCredential: async () => ({
      account: chatReader,
      password: server.issuePassword(chatReader),
    }),
  });

  chat.start();

  const read = (channel: string) => {
    const view = chat.getChannel(channel);

    if (view === null) throw new Error(`No ${channel}`);

    return view;
  };

  await vi.waitFor(() => {
    expect(channels.map((channel) => read(channel).older)).not.toContain(
      "loading",
    );
  });

  return { chat, read };
}

describe("the sample chat", () => {
  it("has unread messages, and channels that are read to the end", async () => {
    startClock(sampleTime);

    const { chat, read } = await openSampleChat();

    expect(
      channels.map((channel) => [channel, read(channel).unread]),
    ).toStrictEqual([
      ["#example-starbase", 2],
      ["#example-command", 0],
      ["#example-beacon", 1],
      ["#example-anvil", 3],
      ["#example-compass", 1],
      ["#example-harbour", 0],
      ["#training-starbase", 0],
      ["#training-command", 0],
      ["#training-skiff", 1],
    ]);
    chat.close();
  });

  it("has requests in progress and done, reactions, and answers to Ada", async () => {
    const { chat, read } = await openSampleChat();
    const starbase = read("#example-starbase");
    const beacon = read("#example-beacon");

    expect(
      [...starbase.requests.values(), ...beacon.requests.values()].map(
        ({ officers }) => officers.map(({ stage }) => stage),
      ),
    ).toStrictEqual([["done"], ["done"], ["working"]]);
    expect(starbase.reactions.size).toBe(3);
    expect(starbase.lines.filter(({ replyTo }) => replyTo)).toHaveLength(1);

    const own = new Map(beacon.lines.map((line) => [line.id, line.own]));

    expect(
      beacon.lines
        .filter((line) => own.get(line.replyTo))
        .map(({ from }) => from),
    ).toStrictEqual(["example-perseus", "joe", "ada", "joe"]);
    chat.close();
  });

  it("has older messages for a second page", async () => {
    const { chat, read } = await openSampleChat();
    const before = read("#example-beacon").lines.length;

    expect(read("#example-beacon").older).toBe("available");
    chat.loadOlder("#example-beacon");
    await vi.waitFor(() => {
      expect(read("#example-beacon").older).toBe("none");
    });
    expect(read("#example-beacon").lines.length).toBeGreaterThan(before);
    chat.close();
  });
});
