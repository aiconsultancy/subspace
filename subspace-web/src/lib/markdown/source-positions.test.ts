import { describe, expect, it } from "vitest";

import { compileRefPattern } from "@/lib/refs/ref-pattern.ts";

import { renderMarkdown, renderPlacedMarkdown } from "./render-markdown.ts";

import type { SourcePositions } from "./source-positions.ts";

const OPTIONS = { refPattern: compileRefPattern(["WEB"]) };

/** One of everything the parser reads, most of it nested in something else. */
const EVERYTHING = [
  "# Plan &amp; *scope* for WEB-12, WEB-13.",
  "",
  "Text with **bold _and_ more**, \\*stars\\*, `` a`b `` and `c\nd`, ~~no~~ and",
  'a [link `x` &copy;](https://example.com "Title"), <https://example.com/a>,',
  "https://example.com/b, [ref][a], ![alt](https://example.com/i.png),",
  "@[Ada Kim](member:11111111-1111-4111-8111-111111111111) <b>raw</b> 👩‍💻.",
  "",
  "[a]: https://example.com/ref",
  "",
  "Under",
  "-----",
  "",
  "1. one  ",
  "   two",
  "   - [ ] open",
  "   - [x] done **well**",
  "",
  "     > quoted *in* a list",
  "     lazily",
  "2. three",
  "",
  "   ```ts",
  "   const a = 1;",
  "",
  "     const b = 2;",
  "   ```",
  "",
  "> > deep",
  ">",
  "> | A | B |",
  "> | --- | --- |",
  String.raw`> | a \| b | **c** |`,
  "> | only one |",
  "",
  "    indented",
  "      code",
  "",
  "<div>",
  "raw *html*",
  "</div>",
  "",
  "***",
].join("\n");

/** The visible characters of the rendered text that are not as in the source. */
function differences({ source, text, from, to }: SourcePositions) {
  return Array.from({ length: text.length }, (_, index) => ({
    shown: text[index] ?? "",
    written: source.slice(from[index], to[index]),
  })).filter(({ shown, written }) => shown.trim() !== "" && written !== shown);
}

describe("renderPlacedMarkdown", () => {
  it.each([
    ["LF", EVERYTHING],
    ["CRLF", EVERYTHING.replaceAll("\n", "\r\n")],
  ])("gives the same HTML for %s line ends", (_name, source) => {
    const plain = renderMarkdown(source, OPTIONS);
    const { positions, ...placed } = renderPlacedMarkdown(source, OPTIONS);

    expect(placed).toStrictEqual(plain);
    expect(positions.source).toBe(EVERYTHING);
  });

  it("places each character at itself, or at what it stands for", () => {
    const { html, positions } = renderPlacedMarkdown(EVERYTHING, OPTIONS);
    const template = document.createElement("template");

    template.innerHTML = html;

    expect(positions.text).toBe(template.content.textContent);

    expect(differences(positions)).toStrictEqual(
      [
        ["&", "&amp;"],
        ["*", String.raw`\*`],
        ["*", String.raw`\*`],
        ["©", "&copy;"],
        ...Array.from("[Image: alt]").map((shown) => [
          shown,
          "![alt](https://example.com/i.png)",
        ]),
        ...Array.from("@Ada Kim").map((shown) => [
          shown,
          "@[Ada Kim](member:11111111-1111-4111-8111-111111111111)",
        ]),
        ["✓", ""],
      ]
        .filter(([shown]) => shown !== " ")
        .map(([shown, written]) => ({ shown, written })),
    );
  });

  it("places tabs and code after an empty nested list item", () => {
    const source =
      "- - \r\n\r\n    ~~~diff\r\n    @@ -1 +1 @@\r\n     \tcontext\r\n    ~~~";

    const { positions } = renderPlacedMarkdown(source);
    const first = positions.text.indexOf("\tcontext");
    const start = positions.source.indexOf("\tcontext");

    expect(first).toBeGreaterThanOrEqual(0);
    expect(positions.from[first]).toBe(start);
    expect(positions.to[first + "\tcontext".length - 1]).toBe(
      start + "\tcontext".length,
    );
  });

  it("places a fence after a lazily continued nested quote", () => {
    const source = "> > a\nb\n>\n> ~~~ts\r\n> first\r\n> second\r> ~~~";
    const { positions } = renderPlacedMarkdown(source);
    const first = positions.text.indexOf("first\nsecond");

    expect(positions.from[first]).toBe(positions.source.indexOf("first"));
    expect(positions.to[first + "first\nsecond".length - 1]).toBe(
      positions.source.indexOf("second") + "second".length,
    );
  });
});
