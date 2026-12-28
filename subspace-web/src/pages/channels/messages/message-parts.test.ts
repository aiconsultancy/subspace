import { describe, expect, it } from "vitest";

import { readMessage } from "./message-parts.ts";

/** The parts of a message that is one piece of text. */
function partsOf(text: string) {
  const [block] = readMessage(text);

  return block?.type === "text" ? block.parts : [];
}

const text = (value: string, at: number) =>
  ({ type: "text", text: value, at }) as const;

describe("readMessage", () => {
  it("finds links, code and stress, and what they are in", () => {
    expect(
      partsOf("See **`PLAT-1` at https://example.com/a**, or `b`."),
    ).toStrictEqual([
      text("See ", 0),
      {
        type: "strong",
        at: 4,
        parts: [
          { type: "code", text: "PLAT-1", at: 6 },
          text(" at ", 14),
          { type: "link", text: "https://example.com/a", at: 18 },
        ],
      },
      text(", or ", 41),
      { type: "code", text: "b", at: 46 },
      text(".", 49),
    ]);
  });

  it("leaves the sentence's punctuation out of an address", () => {
    expect(
      partsOf("(https://example.com/a_(b)?c=1), https://example.com/d)."),
    ).toStrictEqual([
      text("(", 0),
      { type: "link", text: "https://example.com/a_(b)?c=1", at: 1 },
      text("), ", 30),
      { type: "link", text: "https://example.com/d", at: 33 },
      text(").", 54),
    ]);
  });

  it.each([
    "https://bank.example@other.example",
    "https://ada:word@example.com/a",
    "https://",
    "ftp://example.com/a",
    "mailto:ada@example.test",
    "//example.com",
  ])("does not link %s", (address) => {
    expect(partsOf(address)).toStrictEqual([text(address, 0)]);
  });

  it("reads the address people see, and not the one that hides in it", () => {
    expect(partsOf("https://example\u202E.com\u200B/a")).toStrictEqual([
      { type: "link", text: "https://example.com/a", at: 0 },
    ]);
  });

  it("tells a channel from a pull request and an address", () => {
    expect(
      partsOf("#example-beacon, marsh/tracker#43 https://example.com/#a"),
    ).toStrictEqual([
      { type: "channel", text: "#example-beacon", at: 0 },
      text(", marsh/tracker#43 ", 15),
      { type: "link", text: "https://example.com/#a", at: 34 },
    ]);
  });

  it("does not take a sum or a lone mark for stress or code", () => {
    expect(partsOf("2**3 and 4**5, ** a ** and one `")).toStrictEqual([
      text("2**3 and 4**5, ** a ** and one `", 0),
    ]);
  });

  it("takes a longer run of backticks as Markdown does", () => {
    expect(partsOf("```a ` b```")).toStrictEqual([
      { type: "code", text: "a ` b", at: 0 },
    ]);
  });

  it("sets blocks of code apart, with nothing read inside them", () => {
    expect(
      readMessage(
        "Run this:\n```sh\n# **all** <b>\npnpm test\n```\nThen stop.",
      ),
    ).toStrictEqual([
      { type: "text", at: 0, parts: [text("Run this:", 0)] },
      { type: "code", at: 10, text: "# **all** <b>\npnpm test" },
      { type: "text", at: 43, parts: [text("Then stop.", 43)] },
    ]);
  });

  it("holds nothing for a message that shows nothing", () => {
    expect(readMessage(" \u200B\n")).toStrictEqual([]);
  });
});
