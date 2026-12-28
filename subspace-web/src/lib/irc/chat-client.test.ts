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

/** A page of the channel's history. */
const history = (...lines: readonly string[]) => [
  ":irc.test BATCH +1 chathistory #ops",
  ...lines.map((line) => `@batch=1;${line.slice(1)}`),
  ":irc.test BATCH -1",
];

/** A client that is signed in and in the channel, with these lines held. */
async function connected(lines = [said("m1", "Good morning", 1)]) {
  const all = setUp();

  await vi.advanceTimersByTimeAsync(0);
  all.network.latest.signIn();
  all.network.latest.receive(welcome, joined, ...history(...lines));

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
    const refuse = vi.fn<() => Promise<never>>(async () => {
      throw new Error("No account sign-in for this server");
    });

    const { client, network } = setUp(refuse);

    await vi.advanceTimersByTimeAsync(0);

    expect(client.getStatus()).toStrictEqual({
      state: "offline",
      reason: "No account sign-in for this server",
    });
    expect(refuse).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refuse).toHaveBeenCalledTimes(2);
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
      ...history(
        said("m2", "While you were away", 2),
        said("m3", "Live already", 3),
      ),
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
      ...history(said("m8", "Nearly", 7), said("m9", "Now", 8)),
    );

    expect(client.getChannel(channel)).toMatchObject({ older: "available" });
    expect(texts(client)).toStrictEqual(["Nearly", "Now", "Just in"]);
    network.latest.takeSent();
    client.loadOlder(channel);
    expect(network.latest.takeSent()).toStrictEqual([
      "CHATHISTORY BEFORE #ops msgid=m8 2",
    ]);
  });

  it("puts what it held aside when it was away too long to join it up", async () => {
    const { client, network } = await connected();

    network.latest.receive(
      ":irc.test 005 mira CHATHISTORY=2 :are supported",
      said("m2", "See you", 2),
      "@time=2026-11-13T09:03:00.000Z :mira!u@example.test PART #ops",
      joined,
      ...history(said("m8", "Nearly", 7), said("m9", "Now", 8)),
    );

    expect(client.getChannel(channel)).toMatchObject({ older: "available" });
    expect(texts(client)).toStrictEqual(["Nearly", "Now"]);
    client.markRead(channel);
    expect(client.getChannel(channel)?.unread).toBe(0);
  });

  it("offers no older messages once it holds as many as it can", async () => {
    const { client, network } = await connected(
      Array.from({ length: 9999 }, (_, index) =>
        said(`m${index}`, "Good morning", 1),
      ),
    );

    expect(client.getChannel(channel)).toMatchObject({ older: "available" });
    client.loadOlder(channel);
    network.latest.receive(
      ":irc.test FAIL CHATHISTORY MESSAGE_ERROR BEFORE #ops :Try later",
    );
    expect(client.getChannel(channel)).toMatchObject({ older: "failed" });
    network.latest.receive(said("last", "Just in", 9));
    expect(client.getChannel(channel)).toMatchObject({ older: "none" });
    network.latest.receive(said("m10000", "And another", 9));
    expect(texts(client)).toHaveLength(10_000);
    expect(texts(client)?.at(-1)).toBe("And another");
  });

  it("leaves no gap unnoticed when the line drops before the first page", async () => {
    const { client, network } = setUp();

    await vi.advanceTimersByTimeAsync(0);
    network.latest.signIn();
    network.latest.receive(welcome, joined, said("m1", "Good morning", 1));
    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.signIn();
    network.latest.receive(
      welcome,
      ":irc.test 005 mira CHATHISTORY=2 :are supported",
      joined,
      ...history(said("m8", "Nearly", 7), said("m9", "Now", 8)),
    );

    expect(client.getChannel(channel)).toMatchObject({ older: "available" });
    expect(texts(client)).toStrictEqual(["Nearly", "Now"]);
  });

  it("keeps what it held when the newest page goes back that far", async () => {
    const { client, network } = await connected([
      said("m1", "Good morning", 1),
      said("m2", "See you", 2),
      said("m3", "Bye", 3),
    ]);

    vi.setSystemTime(Date.UTC(2026, 11, 20));
    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.signIn();
    network.latest.receive(
      welcome,
      ":irc.test 005 mira CHATHISTORY=3 :are supported",
      joined,
      ...history(
        said("m2", "See you", 2),
        said("m3", "Bye", 3),
        said("m9", "Back", 8),
      ),
    );

    expect(client.getChannel(channel)).toMatchObject({ older: "none" });
    expect(texts(client)).toStrictEqual([
      "Good morning",
      "See you",
      "Bye",
      "Back",
    ]);
  });

  it("asks for the newest page when its last message may be gone from the server", async () => {
    const { client, network } = await connected();

    vi.setSystemTime(Date.UTC(2026, 11, 20));
    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.signIn();
    network.latest.takeSent();
    network.latest.receive(welcome, joined);

    expect(network.latest.takeSent()).toContain(
      "CHATHISTORY LATEST #ops * 100",
    );
    expect(texts(client)).toStrictEqual(["Good morning"]);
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
    // It does not go on asking a server that has no history to give.
    network.latest.receive(
      ":irc.test FAIL CHATHISTORY MESSAGE_ERROR LATEST #ops :Try later",
    );
    expect(network.latest.takeSent()).toStrictEqual([]);
  });

  it("puts older pages before what it holds, each message once", async () => {
    const { client, network } = await connected([
      said("m8", "Newest", 8),
      ...Array.from({ length: 99 }, (_, index) =>
        said(`f${index}`, "Filler", 7),
      ),
    ]);

    const page = (...lines: readonly string[]) => {
      client.loadOlder(channel);
      expect(client.getChannel(channel)?.older).toBe("loading");
      network.latest.receive(...lines);

      return client.getChannel(channel)?.older;
    };

    expect(client.getChannel(channel)?.older).toBe("available");
    expect(
      page(":irc.test FAIL CHATHISTORY MESSAGE_ERROR BEFORE #ops :Try later"),
    ).toBe("failed");
    expect(
      page(...history(said("m1", "Oldest", 1), said("f0", "Filler", 7))),
    ).toBe("none");
    expect(texts(client)?.slice(0, 2)).toStrictEqual(["Oldest", "Filler"]);
    expect(texts(client)).toHaveLength(101);
  });

  it("puts what it missed after what it held at the same moment", async () => {
    const { client, network } = await connected();

    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.signIn();
    network.latest.receive(
      welcome,
      joined,
      ...history(said("m2", "And one more thing", 1)),
    );

    expect(texts(client)).toStrictEqual(["Good morning", "And one more thing"]);
  });

  it("forgets a failure once another page brought everything", async () => {
    const { client, network } = await connected();

    network.latest.receive(
      ":irc.test KICK #ops mira",
      joined,
      ":irc.test KICK #ops mira",
      joined,
      ...history(said("m2", "Welcome back", 2)),
      ":irc.test FAIL CHATHISTORY MESSAGE_ERROR LATEST #ops :Try later",
      ":irc.test FAIL CHATHISTORY MESSAGE_ERROR LATEST #ops :Try later",
    );

    expect(client.getChannel(channel)?.older).toBe("none");
  });

  it("keeps the server's order when a page repeats a line of the same moment", async () => {
    const { client, network } = await connected();

    network.latest.receive(
      "@account=lark;msgid=j1;time=2026-11-13T09:02:00.000Z :lark!u@example.test JOIN #ops",
    );
    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.signIn();
    network.latest.receive(
      welcome,
      joined,
      ...history(
        "@account=lark;msgid=j1;time=2026-11-13T09:02:00.000Z :lark!u@example.test JOIN #ops",
        said("m2", "Here I am", 2),
      ),
    );

    expect(texts(client)).toStrictEqual([
      "Good morning",
      "joined",
      "Here I am",
    ]);
  });

  it("leaves out an older page that no longer joins what it holds", async () => {
    const { client, network } = await connected();

    network.latest.receive(
      ":irc.test 005 mira CHATHISTORY=2 :are supported",
      // Out and in twice, before the server answers what we ask on entering.
      ":irc.test KICK #ops mira",
      joined,
      ":irc.test KICK #ops mira",
      joined,
      ...history(said("m5", "Fifth", 5), said("m6", "Sixth", 6)),
    );
    client.loadOlder(channel);
    network.latest.receive(
      ...history(said("m8", "Eighth", 8), said("m9", "Ninth", 9)),
      ...history(said("m3", "Third", 3), said("m4", "Fourth", 4)),
    );
    expect(texts(client)).toStrictEqual(["Eighth", "Ninth"]);
    network.latest.takeSent();
    client.loadOlder(channel);

    expect(network.latest.takeSent()).toStrictEqual([
      "CHATHISTORY BEFORE #ops msgid=m8 2",
    ]);
  });

  it("keeps the order of two messages of the same moment on two pages", async () => {
    const { client, network } = await connected([
      said("m2", "And one more thing", 5),
      ...Array.from({ length: 99 }, (_, index) =>
        said(`f${index}`, "Filler", 7),
      ),
    ]);

    client.loadOlder(channel);
    network.latest.receive(...history(said("m1", "Done", 5)));

    expect(texts(client)?.slice(0, 2)).toStrictEqual([
      "Done",
      "And one more thing",
    ]);
  });

  it("shows why it is out of a channel, and what it missed once back", async () => {
    const { client, network } = await connected();

    network.latest.receive(
      "@time=2026-11-13T09:02:00.000Z :tavi!u@example.test KICK #ops mira :Wrong room",
    );
    expect(client.getChannel(channel)).toMatchObject({
      joined: false,
      refusal: "Wrong room",
      people: [],
    });
    network.latest.takeSent();
    network.latest.receive(joined);
    expect(network.latest.takeSent()).toStrictEqual([
      "CHATHISTORY LATEST #ops msgid=m1 500",
    ]);
    network.latest.receive(...history(said("m3", "While you were out", 3)));
    expect(client.getChannel(channel)).toMatchObject({
      joined: true,
      refusal: null,
    });
    expect(texts(client)).toStrictEqual([
      "Good morning",
      "kicked mira (Wrong room)",
      "While you were out",
    ]);
  });

  it("says that it left a channel elsewhere, until it is connected anew", async () => {
    const { client, network } = await connected();

    network.latest.receive(":mira!u@example.test PART #ops");
    expect(client.getChannel(channel)).toMatchObject({
      joined: false,
      refusal: "You left it on another device.",
    });
    network.latest.drop();
    expect(client.getChannel(channel)).toMatchObject({
      joined: false,
      refusal: null,
    });
  });

  it("shows why the server keeps it out of a channel", async () => {
    const { client, network } = await connected();

    network.latest.receive(
      ":mira!u@example.test PART #ops",
      ":irc.test 473 mira #ops :Invite only",
    );

    expect(client.getChannel(channel)).toMatchObject({
      joined: false,
      refusal: "Invite only",
    });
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
    await vi.advanceTimersByTimeAsync(45_000);
    expect(network.latest.takeSent()).toStrictEqual(["PING subspace"]);
    network.latest.receive(":irc.test PONG irc.test subspace");
    await vi.advanceTimersByTimeAsync(45_000);
    expect(client.getStatus().state).toBe("connected");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(client.getStatus().state).toBe("offline");
    expect(network.connections[0]?.isOpen).toBe(false);
  });

  it("makes sure of its connection when the page is shown again", async () => {
    const { client, network } = await connected();

    network.latest.takeSent();
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));

    expect(network.latest.takeSent()).toStrictEqual(["PING subspace"]);
    await vi.advanceTimersByTimeAsync(15_000);

    expect(client.getStatus().state).toBe("offline");
  });

  it("gives up a password or a sign-in that does not come", async () => {
    const { client, network } = setUp(
      async () => Promise.withResolvers<never>().promise,
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.getStatus().state).toBe("offline");

    const silent = setUp();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(silent.client.getStatus().state).toBe("offline");
    expect(silent.network.connections[0]?.isOpen).toBe(false);
    expect(network.connections).toHaveLength(0);
  });

  it("says when the browser refuses the address", async () => {
    const client = new ChatClient({
      address: "ws://chat.example.com",
      channels: [channel],
      open: () => {
        throw new DOMException("An insecure address", "SecurityError");
      },
      getCredential: async () => ({ account: "mira", password }),
    });

    client.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(client.getStatus()).toStrictEqual({
      state: "offline",
      reason: "The browser cannot use this fleet’s chat address.",
    });
    client.close();
  });

  it("stays offline between attempts, until it is let in", async () => {
    const { client, network } = await connected();
    const states: string[] = [];

    client.subscribe(() => {
      states.push(client.getStatus().state);
    });
    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.drop();
    await vi.advanceTimersByTimeAsync(2000);
    network.latest.signIn();
    network.latest.receive(welcome);

    expect(new Set(states)).toStrictEqual(new Set(["offline", "connected"]));
  });

  it("asks again for what was missed when the line drops before it came", async () => {
    const { client, network } = await connected();

    network.latest.drop();
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.signIn();
    network.latest.receive(welcome, joined, said("m3", "Just in", 3));
    network.latest.drop();
    await vi.advanceTimersByTimeAsync(2000);
    network.latest.signIn();
    network.latest.takeSent();
    network.latest.receive(welcome, joined);
    expect(network.latest.takeSent()).toContain(
      "CHATHISTORY LATEST #ops msgid=m1 500",
    );
    network.latest.receive(
      ...history(said("m2", "Nearly lost", 2), said("m3", "Just in", 3)),
    );

    expect(texts(client)).toStrictEqual([
      "Good morning",
      "Nearly lost",
      "Just in",
    ]);
  });

  describe("when what was missed did not load", () => {
    /** Back after an absence, of which the server will not tell. */
    async function withGap() {
      const all = await connected();

      const refused =
        ":irc.test FAIL CHATHISTORY MESSAGE_ERROR LATEST #ops :Try later";

      all.network.latest.drop();
      await vi.advanceTimersByTimeAsync(1000);
      all.network.latest.signIn();
      all.network.latest.receive(welcome, joined, said("m5", "Just in", 5));
      all.network.latest.receive(refused, refused);
      all.network.latest.takeSent();

      return all;
    }

    it("says so, and marks nothing after it as read", async () => {
      const { client, network } = await withGap();

      expect(client.getChannel(channel)).toMatchObject({
        missed: true,
        older: "failed",
      });
      expect(texts(client)).toStrictEqual(["Good morning", "Just in"]);
      expect(client.markRead(channel)).toBe(false);
      expect(network.latest.takeSent()).toStrictEqual([]);
    });

    it("loads it on request, and can then be marked as read", async () => {
      const { client, network } = await withGap();

      client.loadOlder(channel);
      network.latest.takeSent();
      network.latest.receive(
        ...history(said("m2", "Nearly lost", 2), said("m5", "Just in", 5)),
      );

      expect(client.getChannel(channel)?.missed).toBe(false);
      expect(texts(client)).toStrictEqual([
        "Good morning",
        "Nearly lost",
        "Just in",
      ]);
      expect(client.markRead(channel)).toBe(true);
      expect(network.latest.takeSent()).toStrictEqual([
        "MARKREAD #ops timestamp=2026-11-13T09:05:00.000Z",
      ]);
    });
  });

  it("takes a failure that names no channel for the oldest request", async () => {
    const { client, network } = await connected();

    client.setChannels([channel, "#design"]);
    await vi.advanceTimersByTimeAsync(0);
    network.latest.signIn();
    network.latest.receive(
      welcome,
      ":mira!u@example.test JOIN #design",
      joined,
      ":irc.test FAIL CHATHISTORY MESSAGE_ERROR LATEST :Try later",
    );

    expect(client.getChannel("#design")?.older).toBe("failed");
    expect(client.getChannel(channel)?.older).toBe("loading");
    network.latest.takeSent();
    client.loadOlder("#design");
    expect(network.latest.takeSent()).toStrictEqual([
      "CHATHISTORY LATEST #design * 100",
    ]);
  });

  it("gives up on a page or a send that the server never answers", async () => {
    const { client, network } = await connected();

    network.latest.receive(":irc.test KICK #ops mira", joined);
    network.latest.takeSent();

    const sent = client.send(channel, "Is anyone there?");

    await vi.advanceTimersByTimeAsync(30_000);

    await expect(sent).resolves.toStrictEqual({ status: "unconfirmed" });
    expect(client.getStatus().state).toBe("connected");
    expect(client.getChannel(channel)?.older).toBe("failed");
    client.loadOlder(channel);
    expect(network.latest.takeSent()).toContain(
      "CHATHISTORY LATEST #ops msgid=m1 500",
    );
  });

  it("goes on past a page that holds only reactions", async () => {
    const { client, network } = await connected(
      Array.from(
        { length: 100 },
        (_, index) =>
          `@account=tavi;msgid=r${index};time=2026-11-13T09:01:00.000Z;+draft/react=ok;+draft/reply=m0 :tavi!u@example.test TAGMSG #ops`,
      ),
    );

    network.latest.takeSent();
    expect(client.getChannel(channel)).toMatchObject({
      lines: [],
      older: "available",
    });
    client.loadOlder(channel);

    expect(network.latest.takeSent()).toStrictEqual([
      "CHATHISTORY BEFORE #ops msgid=r0 100",
    ]);
  });

  it("marks as read again what the server may not have heard of", async () => {
    const { client, network } = await connected();
    const unread = () => client.getChannel(channel)?.unread;

    network.latest.receive(
      ":irc.test MARKREAD #ops timestamp=2026-11-13T09:01:00.000Z",
      said("m2", "News", 2),
    );
    client.markRead(channel);
    expect(unread()).toBe(0);
    network.latest.drop();
    expect(unread()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    network.latest.signIn();
    network.latest.receive(welcome, joined, ...history());
    network.latest.takeSent();
    client.markRead(channel);

    expect(network.latest.takeSent()).toStrictEqual([
      "MARKREAD #ops timestamp=2026-11-13T09:02:00.000Z",
    ]);
  });

  it("marks nothing as read while no device can be told", async () => {
    const { client, network } = await connected();

    network.latest.receive(said("m2", "News", 2));
    network.latest.drop();
    client.markRead(channel);

    expect(client.getChannel(channel)?.unread).toBe(1);
  });

  describe("who is away", () => {
    async function withPeople() {
      const all = await connected();

      all.network.latest.receive(
        ":irc.test 353 mira = #ops :mira tavi lark",
        ":irc.test 366 mira #ops :End of NAMES list",
        ":irc.test 352 mira #ops u example.test irc.test tavi G :0 Tavi",
        ":irc.test 352 mira #ops u example.test irc.test lark H :0 Lark",
        ":irc.test 315 mira #ops :End of WHO list",
      );

      return all;
    }

    const away = (client: ChatClient) =>
      client
        .getChannel(channel)
        ?.people.filter((person) => person.away)
        .map(({ nick }) => nick);

    it("comes from the server, at first and as it changes", async () => {
      const { client, network } = await withPeople();

      expect(away(client)).toStrictEqual(["tavi"]);
      network.latest.receive(
        ":tavi!u@example.test AWAY",
        ":lark!u@example.test AWAY :Offline",
      );
      expect(away(client)).toStrictEqual(["lark"]);
    });

    it("goes along with a new nick", async () => {
      const { client, network } = await withPeople();

      network.latest.receive(":tavi!u@example.test NICK wren");

      expect(away(client)).toStrictEqual(["wren"]);
    });

    it("ends when the person leaves, and comes back", async () => {
      const { client, network } = await withPeople();

      network.latest.receive(
        ":tavi!u@example.test QUIT",
        "@account=tavi :tavi!u@example.test JOIN #ops",
      );

      expect(away(client)).toStrictEqual([]);
    });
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

  it("connects again for a new channel, and goes on where it was", async () => {
    const { client, network } = await connected();
    const [first] = network.connections;

    const seen: unknown[] = [];

    client.subscribe(() => {
      seen.push(client.getChannel(channel)?.joined);
    });
    client.setChannels([channel, "#design"]);
    expect(seen).toStrictEqual([false]);
    await vi.advanceTimersByTimeAsync(0);
    expect(first?.isOpen).toBe(false);
    network.latest.signIn();
    network.latest.takeSent();
    network.latest.receive(welcome, joined);

    expect(network.latest.takeSent()).toStrictEqual([
      "JOIN #ops,#design",
      "CHATHISTORY LATEST #ops msgid=m1 500",
    ]);
    expect(texts(client)).toStrictEqual(["Good morning"]);
  });

  it("stops following a channel without a new connection", async () => {
    const { client, network } = await connected();

    client.setChannels([]);
    network.latest.receive(said("m2", "Nobody listens", 2));

    expect(client.getChannel(channel)).toBeNull();
    expect(network.connections).toHaveLength(1);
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
