import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { fleetChannels } from "@/pages/channels/channels.ts";

import { commsMessages } from "./comms.ts";

import type { ChannelRead } from "@/integrations/chat/read-record.ts";
import type { ChatLine } from "@/lib/irc/model.ts";

const { officers } = fleetChannels(exampleFleet, true);

const line = (
  id: string,
  time: number,
  more: Partial<ChatLine> = {},
): ChatLine => ({
  id,
  time,
  own: false,
  replyTo: null,
  progress: null,
  result: null,
  kind: "message",
  from: "rui",
  account: "rui",
  text: id,
  mention: false,
  addressed: false,
  ...more,
});

const question = line("question", 1, {
  own: true,
  from: "ada",
  account: "ada",
});

const fromRowan = { from: "example-rowan", account: "example-rowan" };

/** From the start, and nothing of it seen. */
const unseen: ChannelRead = { since: 0, seen: new Map() };

const read = (
  lines: readonly ChatLine[],
  {
    record = unseen,
    readUntil = null,
  }: {
    readonly record?: ChannelRead | undefined;
    readonly readUntil?: number | null;
  } = {},
) => commsMessages({ lines, readUntil }, officers, record);

const unreadOf = (...values: Parameters<typeof read>) =>
  read(...values).flatMap(({ line: { id }, unread }) => (unread ? [id] : []));

describe("the messages for the person", () => {
  it("are those that ask something of them, and the direct answers to theirs", () => {
    expect(
      read([
        question,
        line("asks", 2, { addressed: true }),
        line("answers", 3, { replyTo: "question" }),
        line("answers and asks", 4, { replyTo: "question", addressed: true }),
      ]),
    ).toMatchObject([
      { kind: "mention", line: { id: "asks" }, thread: null },
      { kind: "reply", line: { id: "answers" }, thread: "question" },
      { kind: "mention", line: { id: "answers and asks" }, thread: "question" },
    ]);
  });

  it("are not what only names them, answers someone else, or is their own", () => {
    expect(
      read([
        question,
        line("names", 2, { mention: true }),
        line("answers", 3, { replyTo: "question", own: true }),
        line("goes on", 4, { replyTo: "answers of another" }),
        line("leaves", 5, { kind: "part", replyTo: "question" }),
      ]),
    ).toStrictEqual([]);
  });

  it("leave out what the fleet's officers say, but not who takes their name", () => {
    expect(
      read([
        question,
        line("answer", 2, { ...fromRowan, replyTo: "question" }),
        line("request", 3, { ...fromRowan, addressed: true }),
        line("impostor", 4, { ...fromRowan, account: "rui", addressed: true }),
      ]).map(({ line: { id } }) => id),
    ).toStrictEqual(["impostor"]);
  });

  it("name the first message of a long thread", () => {
    expect(
      read([
        line("start", 1),
        line("mine", 2, { own: true, replyTo: "start" }),
        line("answer", 3, { replyTo: "mine" }),
      ]),
    ).toMatchObject([{ line: { id: "answer" }, thread: "start" }]);
  });

  it("are unread until the channel was read to them", () => {
    const lines = [
      line("first", 2, { addressed: true }),
      line("second", 3, { addressed: true }),
    ];

    expect(unreadOf(lines)).toStrictEqual(["first", "second"]);
    expect(unreadOf(lines, { readUntil: 2 })).toStrictEqual(["second"]);
  });

  it("stay unread in a thread that was not opened", () => {
    const lines = [question, line("answer", 2, { replyTo: "question" })];

    expect(unreadOf(lines, { readUntil: 9 })).toStrictEqual(["answer"]);
    expect(
      unreadOf(lines, { record: { since: 0, seen: new Map([["answer", 2]]) } }),
    ).toStrictEqual([]);
  });

  it("are read when they are older than the record, or it has not started", () => {
    const lines = [line("asks", 2, { addressed: true })];

    expect(
      unreadOf(lines, { record: { since: 2, seen: new Map() } }),
    ).toStrictEqual([]);
    expect(
      commsMessages({ lines, readUntil: null }, officers, undefined),
    ).toMatchObject([{ unread: false }]);
  });
});
