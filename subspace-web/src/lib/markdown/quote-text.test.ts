import { describe, expect, it } from "vitest";

import { quoteText } from "./quote-text.ts";

const said = (quote: string, before = "", after = "") =>
  quoteText({ quote, before, after });

describe("quoteText", () => {
  it.each([
    [
      "markup",
      "**Owner:** see [the plan](https://example.com)",
      "Owner: see the plan",
    ],
    [
      "lines and paragraphs",
      "One\ntwo.\n\n- three\n- four",
      "One two. three four",
    ],
    [
      "text that only looks like markup",
      "2 ** 3 is `2 ** 3`",
      "2 ** 3 is 2 ** 3",
    ],
    ["what has no words", "---", "---"],
  ])("reads %s", (_, quote, words) => {
    expect(said(quote)).toBe(words);
  });

  it("reads a quote that begins or ends inside bold text or code", () => {
    expect(said("pays.** Wants", "- **The person who ", " invoices.")).toBe(
      "pays. Wants",
    );
    expect(said("see `make", "Then ", " check` now.")).toBe("see make");
  });

  it("reads a cell with its table", () => {
    expect(said("under 8", "| Goal | |\n| --- | --- |\n| 24 | ", " |\n")).toBe(
      "under 8",
    );
  });

  it("looks no further than the paragraph, which can be cut", () => {
    expect(
      said("a **bold** word", "code\n```\n\nThis is ", ".\n\n```\nx"),
    ).toBe("a bold word");
  });
});
