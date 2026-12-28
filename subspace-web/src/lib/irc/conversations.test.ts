/**
 * Conversations that this client and the desktop app must show alike. The
 * desktop app decides what is right and writes the `expect` steps; see
 * `subspace-desktop/spaces/irc/crates/core/src/conversations.rs`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testNetwork } from "@/test/irc-connection.ts";

import { ChatClient } from "./chat-client.ts";

import type { ChannelView } from "./channel-log.ts";
import type { ChatLine } from "./model.ts";
import type { OfficerProgress } from "./requests.ts";

type Step =
  | { readonly connect: readonly string[] }
  | { readonly expect: unknown }
  | { readonly markRead: boolean }
  | { readonly receive: readonly string[] }
  | {
      readonly send: {
        readonly text: string;
        readonly replyTo: string | null;
      };
    };

interface Conversation {
  readonly about: string;
  readonly steps: readonly Step[];
}

const conversations = import.meta.glob<Conversation>("./conversations/*.json", {
  eager: true,
  import: "default",
});

const channel = "#ops";

/** What both clients send in the same words. */
const compared = /^(?:@\S+ )?(?:BATCH|CHATHISTORY|JOIN|MARKREAD|PRIVMSG) /u;

/** A line without the names each client makes up for its own requests. */
const withoutNames = (line: string) =>
  line
    .replace(/(?<=[@;])label=web-\d+;?/u, "")
    .replace(/^@ /u, "")
    .replace(/;(?= )/u, "")
    .replaceAll(/web-\d+/gu, "sent");

const iso = (time: number) => new Date(time).toISOString();

const shownLine = (line: ChatLine) => ({
  id: line.id,
  time: iso(line.time),
  kind: line.kind,
  from: line.from,
  text: line.text,
  replyTo: line.replyTo,
  own: line.own,
  mention: line.mention,
});

const shownRequest = (progress: OfficerProgress) => ({
  officer: progress.officer,
  label: progress.label,
  stage: progress.stage,
  active: progress.active,
  stale: progress.stale,
  outcome: progress.outcome,
  tookMs: progress.took,
});

const shows = (view: ChannelView | null, sent: readonly string[]) =>
  view && {
    sent: sent.filter((line) => compared.test(line)).map(withoutNames),
    topic: view.topic,
    people: view.people.map(({ nick }) => nick).toSorted(),
    lines: view.lines.map(shownLine),
    unread: view.unread,
    mentions: view.mentions,
    readUntil: view.readUntil === null ? null : iso(view.readUntil),
    older: view.older,
    requests: Object.fromEntries(
      [...view.requests].map(([id, { officers }]) => [
        id,
        officers.map(shownRequest),
      ]),
    ),
    reactions: Object.fromEntries(view.reactions),
  };

const expected = (steps: readonly Step[]) =>
  steps.flatMap((step) => ("expect" in step ? [step.expect] : []));

/** Plays the steps to a new client; returns what it showed at each `expect`. */
async function play(steps: readonly Step[]) {
  const network = testNetwork();

  const client = new ChatClient({
    address: "wss://chat.example.com",
    channels: [channel],
    open: network.open,
    getCredential: async () => ({ account: "mira", password: "once" }),
  });

  const seen: unknown[] = [];

  client.start();

  for (const step of steps)
    if ("connect" in step) {
      network.connections.at(-1)?.drop();
      // Longer than the pause before another attempt.
      await vi.advanceTimersByTimeAsync(2000);
      network.latest.signIn();
      network.latest.receive(...step.connect);
    } else if ("receive" in step) network.latest.receive(...step.receive);
    else if ("send" in step)
      void client.send(channel, step.send.text, {
        replyTo: step.send.replyTo,
      });
    else if ("markRead" in step) client.markRead(channel);
    else {
      const sent = network.connections.flatMap((one) => one.takeSent());

      seen.push(shows(client.getChannel(channel), sent));
    }

  client.close();

  return seen;
}

describe("conversations shared with the desktop app", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 13, 9) });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(Object.entries(conversations))("%s", async (_, { steps }) => {
    await expect(play(steps)).resolves.toStrictEqual(expected(steps));
  });
});
