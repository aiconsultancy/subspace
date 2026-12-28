/** The chat client against the real IRC image; `pnpm check:irc` runs it. */
import { afterEach, describe, expect, inject, it, vi } from "vitest";

import { ChatClient } from "./chat-client.ts";
import { openWebSocket } from "./lines-transport.ts";
import { isMessage } from "./model.ts";

import type { LineConnection, OpenLines } from "./lines-transport.ts";

declare module "vitest" {
  interface ProvidedContext {
    readonly ircAddress: string;
  }
}

const channel = "#ops";
const clients: ChatClient[] = [];
const patience = { timeout: 15_000, interval: 50 };

/** The server makes its accounts and channels before it lets anyone in. */
const startPatience = { timeout: 45_000, interval: 50 };

function openChat(account: string, open: OpenLines = openWebSocket) {
  const client = new ChatClient({
    address: inject("ircAddress"),
    channels: [channel],
    open,
    getCredential: async () => ({ account, password: `${account}-password` }),
  });

  clients.push(client);
  client.start();

  return client;
}

/** A way to the server that can be lost and found again. */
function unreliableLine() {
  let isLost = false;
  let drop: (() => void) | undefined;

  const open: OpenLines = (address, events) => {
    if (isLost) {
      queueMicrotask(() => {
        events.onClose();
      });

      return { send: vi.fn<() => void>(), close: vi.fn<() => void>() };
    }

    const connection: LineConnection = openWebSocket(address, events);

    drop = () => {
      connection.close();
      events.onClose();
    };

    return connection;
  };

  return {
    open,
    lose: () => {
      isLost = true;
      drop?.();
    },
    find: () => {
      isLost = false;
    },
  };
}

const view = (client: ChatClient) => client.getChannel(channel);

/** What people said, without who came and went. */
const messages = (client: ChatClient) =>
  (view(client)?.lines ?? []).flatMap((line) =>
    isMessage(line) ? [{ id: line.id, from: line.from, text: line.text }] : [],
  );

const texts = (client: ChatClient) => messages(client).map(({ text }) => text);

const firstId = (client: ChatClient) => messages(client)[0]?.id ?? "";

async function hasJoined(client: ChatClient) {
  await vi.waitFor(() => {
    expect(view(client)).toMatchObject({
      joined: true,
      older: "none",
      topic: "Work in progress",
    });
  }, startPatience);
}

describe("the chat client and the real IRC server", () => {
  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
  });

  it("agrees with other clients, also after a lost connection", async () => {
    const line = unreliableLine();
    const mira = openChat("mira", line.open);
    const elsewhere = openChat("mira");
    const tavi = openChat("tavi");

    await Promise.all(
      [mira, elsewhere, tavi].map(async (client) => hasJoined(client)),
    );

    const greeting = "Good morning, mira\n\nThree lines,  spaces kept";

    await expect(tavi.send(channel, greeting)).resolves.toStrictEqual({
      status: "sent",
    });
    await vi.waitFor(() => {
      expect(texts(mira)).toStrictEqual([greeting]);
      expect(view(mira)).toMatchObject({ unread: 1, mentions: 1 });
      expect(view(elsewhere)).toMatchObject({ unread: 1, mentions: 1 });
    }, patience);

    const id = firstId(mira);

    mira.react(channel, id, "👍", true);
    mira.setTyping(channel, "active");
    elsewhere.markRead(channel);
    await vi.waitFor(() => {
      expect(view(tavi)?.reactions.get(id)?.[0]?.nicks).toStrictEqual(["mira"]);
      expect(view(tavi)?.typing).toStrictEqual(["mira"]);
      expect(view(mira)?.unread).toBe(0);
    }, patience);

    line.lose();
    expect(mira.getStatus().state).toBe("offline");
    await tavi.send(channel, "One", { replyTo: id });
    await tavi.send(channel, "Two", { replyTo: id });
    line.find();
    await vi.waitFor(() => {
      expect(texts(mira)).toStrictEqual([greeting, "One", "Two"]);
      expect(messages(mira)).toStrictEqual(messages(tavi));
      expect(view(mira)?.unread).toBe(2);
      expect(view(elsewhere)?.unread).toBe(2);
    }, patience);

    // The server says nothing of a channel its account is already in.
    const other = "#design";

    elsewhere.setChannels([channel, other]);
    await vi.waitFor(() => {
      expect(elsewhere.getChannel(other)?.older).toBe("none");
    }, patience);
    await elsewhere.send(other, "A first sketch");
    mira.setChannels([channel, other]);
    await vi.waitFor(() => {
      expect(mira.getChannel(other)).toMatchObject({
        joined: true,
        topic: "Work in progress",
        lines: elsewhere.getChannel(other)?.lines,
      });
      expect(view(mira)?.older).toBe("none");
    }, patience);

    await mira.send(channel, "Back again");
    await vi.waitFor(() => {
      expect(texts(tavi)).toHaveLength(4);
      expect(messages(mira)).toStrictEqual(messages(tavi));
      expect(messages(mira)).toStrictEqual(messages(elsewhere));
    }, patience);
  }, 120_000);

  it("tells the sender which message arrived, when nobody could answer the send", async () => {
    const line = unreliableLine();
    const mira = openChat("mira", line.open);
    const tavi = openChat("tavi");

    await Promise.all([mira, tavi].map(async (client) => hasJoined(client)));

    const sent = [
      mira.send(channel, "Did this arrive?", { sentId: "one-line" }),
      mira.send(channel, "And\nthis?", { sentId: "two-lines" }),
    ];

    line.lose();
    await expect(Promise.all(sent)).resolves.toStrictEqual([
      { status: "unconfirmed" },
      { status: "unconfirmed" },
    ]);
    line.find();

    const lastIds = (client: ChatClient) =>
      view(client)
        ?.lines.filter((held) => isMessage(held))
        .slice(-2)
        .map(({ text, sentId }) => [text, sentId]);

    await vi.waitFor(() => {
      expect(lastIds(mira)).toStrictEqual([
        ["Did this arrive?", "one-line"],
        ["And\nthis?", "two-lines"],
      ]);
      expect(lastIds(tavi)).toStrictEqual([
        ["Did this arrive?", null],
        ["And\nthis?", null],
      ]);
    }, patience);
  }, 120_000);
});
