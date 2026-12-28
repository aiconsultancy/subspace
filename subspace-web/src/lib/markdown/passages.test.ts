import { describe, expect, it } from "vitest";

import { compileRefPattern } from "@/lib/refs/ref-pattern.ts";

import {
  findPassage,
  passageOf,
  passageSource,
  renderedRange,
} from "./passages.ts";
import { renderPlacedMarkdown } from "./render-markdown.ts";

import type { Passage } from "./passages.ts";
import type { TextRange } from "./source-positions.ts";

const PATTERN = compileRefPattern(["WEB"]);

function positionsIn(source: string) {
  return renderPlacedMarkdown(source, { refPattern: PATTERN }).positions;
}

/** Selects `shown` in the rendered text, from its last place when it is there more than once. */
function select(source: string, shown: string) {
  const positions = positionsIn(source);
  const start = positions.text.lastIndexOf(shown);

  expect(start, `"${shown}" in the rendered text`).not.toBe(-1);

  return passageOf(positions, { start, end: start + shown.length });
}

function passage(source: string, shown: string): Passage {
  const selected = select(source, shown);

  if (typeof selected === "string") throw new Error(selected);

  return selected;
}

/** How often the API's own check finds the passage: it must be once. */
function places(source: string, { quote, before, after }: Passage): number {
  const content = passageSource(source);
  const wanted = before + quote + after;

  return Array.from({ length: content.length }, (_, index) => index).filter(
    (index) => content.startsWith(wanted, index),
  ).length;
}

const TABLE = [
  "| Fleet | Notes |",
  "| :-- | --: |",
  String.raw`| North | first \| second |`,
  "| South | see **the plan** now |",
].join("\n");

describe("passageOf", () => {
  it.each([
    ["part of a sentence", "The fleet sails at dawn.", "sails at", "sails at"],
    ["a word in bold text", "**Owner:** Ada Kim", "Owner", "Owner"],
    ["all of the bold text", "**Owner:** Ada Kim", "Owner:", "Owner:"],
    [
      "bold text and what follows it",
      "**Owner:** Ada Kim",
      "Owner: Ada",
      "**Owner:** Ada",
    ],
    [
      "emphasis inside bold text",
      "a **bold *and slanted* end** b",
      "bold and slanted end",
      "bold *and slanted* end",
    ],
    [
      "all of the emphasis around text",
      "a **bold *and slanted* end** b",
      "a bold and slanted end b",
      "a **bold *and slanted* end** b",
    ],
    ["doubled markers", "so ***very*** near", "very near", "***very*** near"],
    ["text that is struck out", "not ~~now~~ later", "not now", "not ~~now~~"],
    [
      "a link and what comes before it",
      "See [the guide](https://example.com/guide) first.",
      "See the guide",
      "See [the guide](https://example.com/guide)",
    ],
    [
      "part of a link",
      "See [the guide](https://example.com/guide) first.",
      "guide",
      "guide",
    ],
    [
      "a link with brackets in its text",
      String.raw`See [the \[old\] guide](https://example.com).`,
      "See the [old] guide",
      String.raw`See [the \[old\] guide](https://example.com)`,
    ],
    [
      "a bare address",
      "At https://example.com/a_b_c today",
      "https://example.com/a_b_c today",
      "https://example.com/a_b_c today",
    ],
    ["inline code", "Run `mise run check` first", "run check", "run check"],
    [
      "inline code and what surrounds it",
      "Run `` a`b `` first",
      "Run a`b first",
      "Run `` a`b `` first",
    ],
    [
      "two paragraphs",
      "The first one.\n\nThe second one.",
      "first one.\nThe second",
      "first one.\n\nThe second",
    ],
    [
      "lines of one paragraph",
      "one\ntwo  \nthree",
      "one\ntwothree",
      "one\ntwo  \nthree",
    ],
    ["a heading", "## Next steps ##\n\nSail.", "Next steps", "Next steps"],
    ["an underlined heading", "Next\nsteps\n=====\n\nSail.", "steps", "steps"],
    [
      "items of a list",
      "- one\n- two **three**\n- four",
      "two three\nfour",
      "two **three**\n- four",
    ],
    [
      "an item inside an item",
      "1. one\n   - two\n     still two\n   - three\n2. four",
      "still two",
      "still two",
    ],
    [
      "a second paragraph in an item",
      "- one\n\n  two *three*\n\n- four",
      "two three",
      "two *three*",
    ],
    [
      "a task",
      "- [x] Load **stores**\n- [ ] Sail",
      "Load stores",
      "Load **stores**",
    ],
    [
      "a task that is not done",
      "- [x] Load\n\n- [ ] Set *sail* now",
      "sail",
      "sail",
    ],
    [
      "a quotation of two lines",
      "> one *two*\n> three\n\nfour",
      "two\nthree",
      "*two*\n> three",
    ],
    ["a list in a quotation", "> - one\n>   - two\n>   - three", "two", "two"],
    ["a table cell", TABLE, "the plan", "the plan"],
    [
      "part of a table cell with a pipe",
      TABLE,
      "first | sec",
      String.raw`first \| sec`,
    ],
    [
      "cells of two rows",
      TABLE,
      "first | second\n\n\nSouth\nsee",
      String.raw`first \| second |` + "\n| South | see",
    ],
    [
      "code in a block",
      "```ts\nconst a = 1;\n  const b = 2;\n```",
      "1;\n  const b",
      "1;\n  const b",
    ],
    [
      "code in a block inside a list",
      "- run:\n\n  ```\n  one\n    two\n  ```\n",
      "one\n  two",
      "one\n    two",
    ],
    ["indented code", "Run:\n\n    one\n    two\n", "one\ntwo", "one\n    two"],
    ["raw HTML", "a <b>bold</b> b", "<b>bold</b>", "<b>bold</b>"],
    ["an escaped character", String.raw`2 \* 3 = 6`, "* 3", String.raw`\* 3`],
    ["a character reference", "R&amp;D &copy; 2026", "&D ©", "&amp;D &copy;"],
    ["an emoji", "Go 👩‍💻🎉 team", "🎉", "🎉"],
    [
      "a mention",
      "Ask @[Mira Fenwick](member:11111111-1111-4111-8111-111111111111) today",
      "Mira",
      "@[Mira Fenwick](member:11111111-1111-4111-8111-111111111111)",
    ],
    ["the key of an issue", "Blocked by WEB-12, again", "WEB-12", "WEB-12"],
    [
      "a link to an image",
      "Before ![the hull](https://example.com/hull.png) after",
      "[Image: the hull] after",
      "![the hull](https://example.com/hull.png) after",
    ],
    [
      "CRLF line ends",
      "one\r\ntwo *three*\r\n\r\nfour",
      "two three\nfour",
      "two *three*\n\nfour",
    ],
  ])("quotes %s", (_name, source, shown, quote) => {
    const selected = passage(source, shown);

    expect(selected.quote).toBe(quote);
    expect(places(source, selected)).toBe(1);
  });

  it("leaves out the space around a selection", () => {
    const positions = positionsIn("one\n\ntwo\n\nthree");

    expect(passageOf(positions, { start: 3, end: 8 })).toMatchObject({
      quote: "two",
    });
  });

  it("tells a sentence from the same one elsewhere", () => {
    const source = "- Check the hull.\n- Load stores.\n- Check the hull.";
    const selected = passage(source, "Check the hull.");

    expect(selected).toStrictEqual({
      quote: "Check the hull.",
      before: "- Check the hull.\n- Load stores.\n- ",
      after: "",
    });
    expect(places(source, selected)).toBe(1);
  });

  it("sends at most 200 characters on each side and never half a character", () => {
    const source = `${"🎉".repeat(150)}x here y${"🎉".repeat(150)}`;
    const selected = passage(source, "here");

    expect(selected.before).toBe(`${"🎉".repeat(99)}x `);
    expect(selected.after).toBe(` y${"🎉".repeat(99)}`);
    expect(places(source, selected)).toBe(1);
  });

  it("widens a selection that starts inside a character", () => {
    const positions = positionsIn("Go 🎉🎉 team");

    expect(passageOf(positions, { start: 4, end: 6 })).toMatchObject({
      quote: "🎉🎉",
    });
  });

  it("refuses a passage whose surroundings are the same elsewhere", () => {
    const line = `${"All hands to the deck. ".repeat(12)}\n\n`;

    expect(select(line.repeat(3), "to the deck. All")).toBe("repeated");
  });

  it("refuses more than the API takes", () => {
    const source = "word ".repeat(2001);

    expect(select(source, source.trim())).toBe("long");
    expect(passage(source, source.slice(5).trim()).quote).toHaveLength(9999);
  });

  it.each([
    ["a diagram", "```mermaid\ngraph TD\n```", "graph"],
    ["nothing but space", "one\n\ntwo", "\n"],
  ])("refuses %s", (_name, source, shown) => {
    expect(select(source, shown)).toBe("unplaced");
  });
});

/** The rendered text in which the stored passage shows. */
function shownText(source: string, stored: Passage): string | null {
  const positions = positionsIn(source);

  const range = findPassage(positions.source, stored, (place) =>
    renderedRange(positions, place),
  );

  return range === null ? null : positions.text.slice(range.start, range.end);
}

/** Where a place starts, when it is one of those that count. */
function startIn(counting: readonly number[], { start }: TextRange) {
  return counting.includes(start) ? start : null;
}

describe("findPassage", () => {
  const stored = { quote: "at dawn", before: "We sail ", after: "." };

  it.each([
    [
      "with the text around it",
      "Up at dawn? We sail at dawn.",
      { start: 20, end: 27 },
    ],
    [
      "alone when it is there once",
      "They leave at dawn, then.",
      { start: 11, end: 18 },
    ],
    ["nowhere when it is there twice", "Up at dawn, off at dawn!", null],
    ["nowhere when it is gone", "We sail at noon.", null],
  ])("finds the quote %s", (_name, source, range) => {
    expect(findPassage(source, stored, (place) => place)).toStrictEqual(range);
  });

  it.each([
    ["the first with the text around it", [26, 43], 26],
    ["the next one when that does not count", [0, 9, 43], 43],
    ["a place without the text around it when it is the only one", [0], 0],
    ["nowhere when two such places count", [0, 9], null],
  ])("takes %s", (_name, counting, start) => {
    const source = "at dawn, at dawn. We sail at dawn. We sail at dawn.";

    expect(
      findPassage(source, stored, (range) => startIn(counting, range)),
    ).toBe(start);
  });

  it("finds what a selection made", () => {
    const source =
      "- [x] Load **stores**\r\n- [ ] See [the guide](https://example.com)";

    expect(shownText(source, passage(source, "stores\n See the guide"))).toBe(
      "stores\n See the guide",
    );
  });
});

describe("renderedRange", () => {
  it.each([
    [
      "starts and ends inside markers",
      "See **the plan** now",
      "*the plan*",
      "the plan",
    ],
    ["holds part of a character reference", "R&amp;D", "amp;D", "&D"],
  ])("shows a passage that %s", (_name, source, quote, shown) => {
    expect(shownText(source, { quote, before: "", after: "" })).toBe(shown);
  });

  it("has nothing for text that a diagram hides", () => {
    const source = "```mermaid\ngraph TD\n```";

    expect(
      shownText(source, { quote: "graph", before: "", after: "" }),
    ).toBeNull();
  });
});
