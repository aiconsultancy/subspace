import { describe, expect, it } from "vitest";

import { readRequests } from "./requests.ts";

import type { ChatLine } from "./model.ts";

const minute = 60_000;

const line = (changes: Partial<ChatLine>): ChatLine => ({
  id: "ask",
  replyTo: null,
  progress: null,
  result: null,
  time: 0,
  kind: "message",
  from: "mira",
  account: "mira",
  text: "",
  own: false,
  mention: false,
  asks: [],
  addressed: false,
  ...changes,
});

/** From when the progress of a request is out of date, after one notice. */
function staleFrom(asks: readonly string[], progress: string, live = true) {
  const lines = [
    line({ asks }),
    line({
      id: "notice",
      kind: "notice",
      replyTo: "ask",
      progress,
      time: minute,
      from: "lark",
      account: "lark",
    }),
  ].map((said) => ({
    line: said,
    live,
    connection: 1,
  }));

  return readRequests(lines, 1).progress.get("ask")?.officers[0]?.staleFrom;
}

describe("the progress of a request", () => {
  it.each([
    ["one of several officers at work", ["lark", "wren"], "tool", 6 * minute],
    ["one who waits for an answer", ["lark", "wren"], "waiting", null],
    ["one who has other work first", ["lark", "wren"], "queued", null],
    ["one who has finished", ["lark", "wren"], "completed", null],
    ["the only officer asked", ["lark"], "tool", null],
  ])("ages for %s", (_, asks, progress, expected) => {
    expect(staleFrom(asks, progress)).toBe(expected);
  });

  it("ages when it comes from history, where nobody saw it go on", () => {
    expect(staleFrom(["lark"], "tool", false)).toBe(6 * minute);
  });
});
