import { describe, expect, it } from "vitest";

import { chatLine } from "@/test/chat-line.ts";

import { readChannelRows } from "./channel-rows.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { ChannelRowsOptions } from "./channel-rows.ts";

const minute = 60_000;
const start = Date.UTC(2026, 11, 3, 9);

const whole = { isWhole: true, unread: null };

/** A line some minutes after nine, with an ID that says when. */
const at = (minutes: number, line: Partial<ChatLine> = {}) =>
  chatLine({ id: `${minutes}`, time: start + minutes * minute, ...line });

/** The rows' types and keys, which say what is shown and in which order. */
function read(
  lines: readonly ChatLine[],
  { isWhole = true, unread = null }: Partial<ChannelRowsOptions> = {},
) {
  return readChannelRows(lines, { isWhole, unread }).rows.map(({ key }) => key);
}

/** Which of the messages go on under the heading before them. */
const grouped = (lines: readonly ChatLine[]) =>
  readChannelRows(lines, whole).rows.flatMap((row) =>
    row.type === "message" ? [row.continues] : [],
  );

describe("the rows of a channel", () => {
  it("shares a heading within five minutes, for one author", () => {
    expect(
      grouped([
        at(0),
        at(5),
        at(10.1),
        at(11, { from: "example-perseus" }),
        at(12, { from: "example-perseus", account: "other" }),
        at(13, { from: "example-perseus", account: "other", kind: "notice" }),
      ]),
    ).toStrictEqual([false, true, false, false, false, false]);
  });

  it("starts a heading after an event and on a new day", () => {
    expect(
      grouped([
        at(0),
        at(1, { kind: "topic" }),
        at(2),
        at(14 * 60 + 59),
        at(15 * 60 + 1),
      ]),
    ).toStrictEqual([false, false, false, false]);
  });

  it("puts a line above each day but the first, which it names apart", () => {
    const timeline = readChannelRows([at(0), at(24 * 60)], whole);

    expect(timeline.firstDay).toBe(start);
    expect(timeline.rows.map(({ type }) => type)).toStrictEqual([
      "message",
      "day",
      "message",
    ]);
  });

  it("keeps the rows' keys when older messages come before them", () => {
    const lines = [
      at(1, { kind: "join" }),
      at(2, { kind: "join" }),
      at(3),
      at(4),
    ];

    expect(read(lines.slice(1))).toStrictEqual(["2", "3", "4"]);
    expect(read(lines)).toStrictEqual(["2", "3", "4"]);
  });

  it("shows people who come and go one after the other as one row", () => {
    expect(
      read([
        at(1, { kind: "join" }),
        at(2, { kind: "quit" }),
        at(3, { kind: "topic" }),
        at(4, { kind: "join" }),
      ]),
    ).toStrictEqual(["2", "3", "4"]);
  });

  it("leaves replies to the message they answer", () => {
    expect(
      read([at(1), at(2, { replyTo: "1" }), at(3, { replyTo: "2" }), at(4)]),
    ).toStrictEqual(["1", "4"]);
  });

  it("shows messages that answer each other", () => {
    expect(
      read([at(1, { replyTo: "2" }), at(2, { replyTo: "1" })]),
    ).toStrictEqual(["1", "2"]);
  });

  it("tells once of replies to a message that is not held", () => {
    const lines = [
      at(1),
      at(2, { replyTo: "lost" }),
      at(3),
      at(4, { replyTo: "lost" }),
    ];

    expect(read(lines)).toStrictEqual(["1", "earlier lost", "3"]);
    expect(readChannelRows(lines, whole).rows[1]).toMatchObject({
      root: "lost",
      replies: 2,
    });
  });

  it("waits with what comes first until older messages have loaded", () => {
    const lines = [at(1, { replyTo: "lost" }), at(2)];
    const unread = { after: start, until: start + 2 * minute };

    expect(read(lines, { isWhole: false, unread })).toStrictEqual(["2"]);
    expect(read(lines, { unread })).toStrictEqual([
      "earlier lost",
      "unread",
      "2",
    ]);
  });
});

describe("the line above new messages", () => {
  const unread = { after: start + 1 * minute, until: start + 3 * minute };

  it("stands above the first one, which gets a heading", () => {
    const { rows } = readChannelRows([at(1), at(2), at(3)], {
      isWhole: true,
      unread,
    });

    expect(rows.map(({ key }) => key)).toStrictEqual(["1", "unread", "2", "3"]);
    expect(rows[2]).toMatchObject({ continues: false });
  });

  it("does not stand above the reader's own message", () => {
    expect(
      read([at(1), at(2, { own: true }), at(3)], { unread }),
    ).toStrictEqual(["1", "2", "unread", "3"]);
  });

  it("does not come with a message that arrives later", () => {
    expect(read([at(1), at(4)], { unread })).toStrictEqual(["1", "4"]);
  });

  it("goes once the reader has answered", () => {
    expect(
      read([at(1), at(2), at(4, { own: true })], { unread }),
    ).toStrictEqual(["1", "2", "4"]);
  });
});
