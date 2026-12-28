import { afterEach, describe, expect, it, vi } from "vitest";

import { chatServer } from "@/mocks/chat.ts";
import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { FleetChats } from "./fleet-chats.ts";

import type { ChatFleet } from "./fleet-chats.ts";

const { host, port, websocketUrl } = exampleFleet.irc;
const channel = exampleFleet.starbaseChannel ?? "";

const fleet: ChatFleet = {
  id: exampleFleet.id,
  address: websocketUrl ?? "",
  host: host ?? "",
  port: port ?? 0,
  channels: [channel],
};

const say = (nick: string, text: string) =>
  chatServer(fleet.host)?.say({
    channel,
    nick,
    command: "PRIVMSG",
    text,
    tags: {},
    time: Date.now(),
  });

const stops: (() => void)[] = [];

/** The example fleet's chat, over a WebSocket to the mock server. */
async function openChat() {
  const services = createTestServices();

  await signInAs(services);

  const chats = new FleetChats(services);

  stops.push(chats.start());
  chats.follow([fleet], Date.now());

  const client = chats.get(fleet.id);

  if (client === null) throw new Error("The chat did not open.");

  await vi.waitFor(() => {
    expect(client.getChannel(channel)?.older).toBe("none");
  });

  return { services, chats, client };
}

describe("the fleets' chats", () => {
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  it("reads and sends messages through the fleet's server", async () => {
    say("example-rowan", "Good morning\nfrom Starbase");

    const { client } = await openChat();

    await expect(client.send(channel, "Good\nmorning")).resolves.toStrictEqual({
      status: "sent",
    });
    expect(client.getChannel(channel)?.lines).toMatchObject([
      {
        from: "example-rowan",
        text: "Good morning\nfrom Starbase",
        own: false,
      },
      { text: "Good\nmorning", own: true },
    ]);
  });

  it("shares what is read between two of the person's connections", async () => {
    const first = await openChat();
    const second = await openChat();

    say("example-rowan", "One for both");
    await vi.waitFor(() => {
      expect(first.client.getChannel(channel)?.unread).toBe(1);
      expect(second.client.getChannel(channel)?.unread).toBe(1);
    });
    first.client.markRead(channel);
    await vi.waitFor(() => {
      expect(second.client.getChannel(channel)?.unread).toBe(0);
    });
  });

  it.each([
    [
      "the person's access changes",
      ({ services }: Awaited<ReturnType<typeof openChat>>) => {
        services.accessResets.run();
      },
    ],
    [
      "the person signs out",
      async ({ services }: Awaited<ReturnType<typeof openChat>>) =>
        services.auth.signOut(),
    ],
    [
      "the fleet is no longer theirs",
      ({ chats }: Awaited<ReturnType<typeof openChat>>) => {
        chats.follow([], Date.now());
      },
    ],
  ])("closes and forgets when %s", async (_, happens) => {
    const chat = await openChat();

    await happens(chat);

    expect(chat.client.getStatus()).toStrictEqual({ state: "closed" });
    expect(chat.client.getChannel(channel)).toBeNull();
    expect(chat.chats.get(fleet.id)).toBeNull();
  });

  it("asks for a reload when the page may not connect to a new address", async () => {
    const { chats } = await openChat();

    // The browser's own event, of a type jsdom does not have.
    document.dispatchEvent(
      Object.assign(new Event("securitypolicyviolation"), {
        blockedURI: "wss://added.chat.example.test/irc",
        disposition: "enforce",
        effectiveDirective: "connect-src",
      }),
    );
    chats.follow(
      [{ ...fleet, address: "wss://added.chat.example.test/irc" }],
      Date.now(),
    );
    await vi.waitFor(() => {
      expect(chats.get(fleet.id)?.getStatus()).toMatchObject({
        state: "offline",
        reason: expect.stringMatching(/Reload the page to connect\.$/u),
      });
    });
  });

  it("keeps a chat that stays, and replaces one whose server moved", async () => {
    const { chats, client } = await openChat();

    chats.follow(
      [{ ...fleet, channels: [channel, "#example-beacon"] }],
      Date.now(),
    );
    expect(chats.get(fleet.id)).toBe(client);
    expect(client.getChannel("#example-beacon")).not.toBeNull();
    chats.follow(
      [{ ...fleet, address: "wss://elsewhere.example.test/irc" }],
      Date.now(),
    );
    expect(chats.get(fleet.id)).not.toBe(client);
    expect(client.getStatus()).toStrictEqual({ state: "closed" });
  });
});
