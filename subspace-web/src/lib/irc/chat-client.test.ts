import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testNetwork } from "@/test/irc-connection.ts";

import { ChatClient } from "./chat-client.ts";

import type { Credential } from "./sign-in.ts";

const channel = "#ops";
const welcome = ":irc.test 001 mira :Welcome";
const joined = ":mira!u@example.test JOIN #ops";

const said = (id: string, text: string, minute: number) =>
  `@account=tavi;msgid=${id};time=2026-11-13T09:0${minute}:00.000Z :tavi!u@example.test PRIVMSG #ops :${text}`;

const password = "a-password-for-one-connection";

function setUp(getCredential?: () => Promise<never>) {
  const network = testNetwork();

  const credential = vi.fn<() => Promise<Credential>>(async () => ({
    account: "mira",
    password,
  }));

  const client = new ChatClient({
    address: "wss://chat.example.com",
    channels: [channel],
    open: network.open,
    getCredential: getCredential ?? credential,
    random: () => 0.5,
  });

  client.start();

  return { client, network, credential };
}

/** A client that is signed in and in the channel, with one line held. */
async function connected() {
  const all = setUp();

  await vi.advanceTimersByTimeAsync(0);
  all.network.latest.signIn();
  all.network.latest.receive(
    welcome,
    joined,
    ":irc.test BATCH +1 chathistory #ops",
    `@batch=1;${said("m1", "Good morning", 1).slice(1)}`,
    ":irc.test BATCH -1",
  );

  return all;
}

const texts = (client: ChatClient) =>
  client.getChannel(channel)?.lines.map(({ text }) => text);

describe("the chat client", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 13, 9) });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("signs in with a password it sends once and does not keep", async () => {
    const { client, network } = setUp();

    await vi.advanceTimersByTimeAsync(0);
    expect(client.getStatus()).toStrictEqual({ state: "connecting" });
    network.latest.signIn();

    const sent = network.latest.takeSent();
    const answer = `AUTHENTICATE ${btoa(`mira\0mira\0${password}`)}`;

    expect(sent.slice(0, 3)).toStrictEqual([
      "CAP LS 302",
      "NICK mira",
      "USER mira 0 * mira",
    ]);
    expect(sent.filter((line) => line === answer)).toHaveLength(1);
    network.latest.receive(welcome);
    expect(client.getStatus()).toStrictEqual({ state: "connected" });
    expect(JSON.stringify(client)).not.toContain(password);
  });

  it("does not join a server that lets it in without a sign-in", async () => {
    const { client, network } = setUp();

    await vi.advanceTimersByTimeAsync(0);
    network.latest.receive(welcome);

    expect(client.getStatus()).toStrictEqual({
      state: "offline",
      reason: "The chat server let us in without signing in.",
    });
    expect(network.latest.isOpen).toBe(false);
  });

  it("says why there is no password and asks again later", async () => {
    const { client, network } = setUp(async () => {
      throw new Error("This server does not sign people in there.");
    });

    await vi.advanceTimersByTimeAsync(0);

    expect(client.getStatus()).toStrictEqual({
      state: "offline",
      reason: "This server does not sign people in there.",
    });
    expect(network.connections).toHaveLength(0);
  });

  it("reconnects with a new password and asks only for what it missed", async () => {
    const { client, network, credential } = await connected();

    network.latest.drop();
    expect(client.getStatus().state).toBe("offline");
    expect(client.getChannel(channel)).toMatchObject({ joined: false });
    await vi.advanceTimersByTimeAsync(1000);
    expect(credential).toHaveBeenCalledTimes(2);
    network.latest.signIn();
    network.latest.receive(welcome, joined);

    expect(network.latest.takeSent()).toContain(
      "CHATHISTORY LATEST #ops msgid=m1 500",
    );
    network.latest.receive(
      said("m3", "Live already", 3),
      ":irc.test BATCH +1 chathistory #ops",
      `@batch=1;${said("m2", "While you were away", 2).slice(1)}`,
      `@batch=1;${said("m3", "Live already", 3).slice(1)}`,
      ":irc.test BATCH -1",
    );
    expect(texts(client)).toStrictEqual([
      "Good morning",
      "While you were away",
      "Live already",
    ]);
  });

  it("starts from the newest page when more was missed than one page holds", async () => {
    const { client, network } = await connected();

    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.signIn();
    network.latest.receive(
      welcome,
      ":irc.test 005 mira CHATHISTORY=2 :are supported",
      joined,
      said("m10", "Just in", 9),
      ":irc.test BATCH +1 chathistory #ops",
      `@batch=1;${said("m8", "Nearly", 8).slice(1)}`,
      `@batch=1;${said("m9", "Now", 9).slice(1)}`,
      ":irc.test BATCH -1",
    );

    expect(client.getChannel(channel)).toMatchObject({ older: "available" });
    expect(texts(client)).toStrictEqual(["Nearly", "Now", "Just in"]);
    network.latest.takeSent();
    client.loadOlder(channel);
    expect(network.latest.takeSent()).toStrictEqual([
      "CHATHISTORY BEFORE #ops timestamp=2026-11-13T09:08:00.000Z 2",
    ]);
  });

  it("asks for the newest page when the server forgot where it was", async () => {
    const { network } = await connected();

    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.signIn();
    network.latest.receive(welcome, joined);
    network.latest.takeSent();
    network.latest.receive(
      ":irc.test FAIL CHATHISTORY INVALID_PARAMS LATEST #ops :Unknown message",
    );

    expect(network.latest.takeSent()).toStrictEqual([
      "CHATHISTORY LATEST #ops * 100",
    ]);
  });

  it("waits longer after each failure, and not at all once back online", async () => {
    const { network } = setUp();

    await vi.advanceTimersByTimeAsync(0);
    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1999);
    expect(network.connections).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(network.connections).toHaveLength(3);
    network.latest.drop();
    globalThis.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(network.connections).toHaveLength(4);
  });

  it("gives up a connection that has gone silent", async () => {
    const { client, network } = await connected();

    network.latest.takeSent();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(network.latest.takeSent()).toStrictEqual(["PING subspace"]);
    network.latest.receive(":irc.test PONG irc.test subspace");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.getStatus().state).toBe("connected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.getStatus().state).toBe("offline");
    expect(network.connections[0]?.isOpen).toBe(false);
  });

  it("tells how a send ended", async () => {
    const { client, network } = await connected();

    network.latest.takeSent();

    const sent = client.send(channel, "Hello");
    const refused = client.send(channel, "Hello again");
    const lost = client.send(channel, "And again");

    const labels = network.latest
      .takeSent()
      .map((line) => /^@label=(\S+)/u.exec(line)?.[1]);

    network.latest.receive(
      `@label=${labels[0]};account=mira;msgid=m2 :mira!u@example.test PRIVMSG #ops Hello`,
      `@label=${labels[1]} :irc.test 404 mira #ops :Cannot send to channel`,
    );
    network.latest.drop();

    await expect(sent).resolves.toStrictEqual({ status: "sent" });
    await expect(refused).resolves.toStrictEqual({
      status: "refused",
      reason: "Cannot send to channel",
    });
    await expect(lost).resolves.toStrictEqual({ status: "unconfirmed" });
    await expect(client.send(channel, "Offline")).resolves.toStrictEqual({
      status: "refused",
      reason: "Not connected.",
    });
  });

  it("refuses a message the server could only carry in part", async () => {
    const { client, network } = await connected();

    network.latest.takeSent();

    await expect(client.send(channel, "x".repeat(4097))).resolves.toStrictEqual(
      {
        status: "refused",
        reason: "The message is too long.",
      },
    );
    expect(network.latest.takeSent()).toStrictEqual([]);
  });

  it("shows who is typing until they stop", async () => {
    const { client, network } = await connected();

    const typing = (state: string) => {
      network.latest.receive(
        `@+typing=${state};account=tavi :tavi!u@example.test TAGMSG #ops`,
      );

      return client.getChannel(channel)?.typing;
    };

    expect(typing("active")).toStrictEqual(["tavi"]);
    expect(typing("done")).toStrictEqual([]);
    expect(typing("active")).toStrictEqual(["tavi"]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(client.getChannel(channel)?.typing).toStrictEqual([]);
  });

  it("says that we are typing now and then, not at every key", async () => {
    const { client, network } = await connected();

    network.latest.takeSent();
    client.setTyping(channel, "active");
    client.setTyping(channel, "active");
    client.setTyping(channel, "done");
    client.setTyping(channel, "done");

    expect(network.latest.takeSent()).toStrictEqual([
      "@+typing=active TAGMSG #ops",
      "@+typing=done TAGMSG #ops",
    ]);
  });

  it("follows a changed set of channels without a new connection", async () => {
    const { client, network } = await connected();

    network.latest.takeSent();
    client.setChannels(["#design"]);

    expect(network.latest.takeSent()).toStrictEqual(["JOIN #design"]);
    expect(client.getChannel(channel)).toBeNull();
    network.latest.receive(said("m2", "Nobody listens", 2));
    expect(client.getChannel(channel)).toBeNull();
  });

  it("forgets everything when it closes, also a password on its way", async () => {
    const { client, network } = await connected();

    client.close();
    expect(network.latest.isOpen).toBe(false);
    expect(client.getChannel(channel)).toBeNull();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(network.connections).toHaveLength(1);

    const next = setUp();

    next.client.close();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(next.network.connections).toHaveLength(0);
  });
});
