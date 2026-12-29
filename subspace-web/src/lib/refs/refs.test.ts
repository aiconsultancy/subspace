import { describe, expect, it } from "vitest";

import { REF_GROUP_CLASS, REF_KIND_ATTRIBUTE, linkRefs } from "./ref-dom.ts";
import { codeSpanRanges, compileRefPattern, findRefs } from "./ref-pattern.ts";
import { refOpenLabel, refPath } from "./ref-route.ts";
import { tokeniseRefs } from "./ref-tokens.ts";
import { wholeRef } from "./whole-ref.ts";

import type { RefMatch, RefPattern } from "./ref-pattern.ts";
import type { RefToken } from "./ref-tokens.ts";

function patternFor(...keys: string[]): RefPattern {
  const pattern = compileRefPattern(keys);

  if (pattern === null) throw new Error("Expected a pattern.");

  return pattern;
}

const PATTERN = patternFor("PLAT", "MOB", "PLATFORM", "UTF", "ISO");

function labels(text: string, pattern: RefPattern | null = PATTERN): string[] {
  return findRefs(text, pattern).map((match) => match.label);
}

describe("wholeRef", () => {
  it.each([
    ["mob-3", "MOB-3", "MOB"],
    [" D-00042-plat ", "D-00042-PLAT", "PLAT"],
    ["PLAT-DOC-4", "PLAT-DOC-4", "PLAT"],
  ])("reads “%s”", (text, key, projectKey) => {
    expect(wholeRef(text)).toMatchObject({ key, projectKey });
  });

  it.each([
    "",
    "PLAT",
    "PLAT-3 first",
    "PLAT-DOC-4/2",
    "ISO-8601",
    "owner/name#12",
    "a0000000-0000-4000-8000-000000000902",
  ])("finds no record in “%s”", (text) => {
    expect(wholeRef(text)).toBeUndefined();
  });
});

describe("compileRefPattern", () => {
  it("keeps only keys that follow the API's rule", () => {
    const pattern = patternFor(
      "PLAT",
      " MOB ",
      "plat",
      "P",
      "A1234567890",
      "9X",
      "OPS2",
    );

    expect([...pattern.projectKeys]).toStrictEqual(["PLAT", "MOB", "OPS2"]);
  });

  it("gives nothing to match without a valid key", () => {
    expect([
      compileRefPattern([]),
      compileRefPattern(["bad key"]),
    ]).toStrictEqual([null, null]);
  });

  it("finds nothing without a pattern", () => {
    expect(labels("PLAT-12", null)).toStrictEqual([]);
  });
});

describe("findRefs", () => {
  it("reads each kind of key", () => {
    expect(
      findRefs("See PLAT-12, D-00042-PLAT and PLAT-DOC-4.", PATTERN),
    ).toStrictEqual([
      {
        kind: "issue",
        key: "PLAT-12",
        projectKey: "PLAT",
        revision: null,
        label: "PLAT-12",
        index: 4,
      },
      {
        kind: "decision",
        key: "D-00042-PLAT",
        projectKey: "PLAT",
        revision: null,
        label: "D-00042-PLAT",
        index: 13,
      },
      {
        kind: "document",
        key: "PLAT-DOC-4",
        projectKey: "PLAT",
        revision: null,
        label: "PLAT-DOC-4",
        index: 30,
      },
    ]);
  });

  it.each([
    ["PLAT-DOC-4 revision 2", 2],
    ["PLAT-DOC-4 Revision 2", 2],
    ["PLAT-DOC-4 revision 3", 3],
    ["PLAT-DOC-4  revision\t5", 5],
    ["PLAT-DOC-4/7", 7],
  ])("reads the revision in %j", (text, revision) => {
    expect(findRefs(text, PATTERN)).toStrictEqual([
      expect.objectContaining({ key: "PLAT-DOC-4", revision, label: text }),
    ]);
  });

  it.each([
    ["PLAT-DOC-4 revision 0", "PLAT-DOC-4"],
    ["PLAT-DOC-4 REVISION 2", "PLAT-DOC-4"],
    ["PLAT-DOC-4 revision", "PLAT-DOC-4"],
  ])("leaves a revision it cannot read out of %j", (text, label) => {
    expect(labels(text)).toStrictEqual([label]);
  });

  it("prefers the longer project key", () => {
    expect(
      findRefs("PLATFORM-3", PATTERN).map((match) => match.projectKey),
    ).toStrictEqual(["PLATFORM"]);
  });

  it.each([
    ["D-00042-MOB", "decision"],
    ["D-0000000001-MOB", "decision"],
    ["MOB-DOC-1", "document"],
    ["MOB-1", "issue"],
    ["MOB-9999999999", "issue"],
  ])("reads %s as a %s", (text, kind) => {
    expect(findRefs(text, PATTERN).map((match) => match.kind)).toStrictEqual([
      kind,
    ]);
  });

  it.each([
    ["a leading zero", "PLAT-012"],
    ["too many digits", "PLAT-12345678901"],
    ["a decision with four digits", "D-0042-PLAT"],
    ["a decision with eleven digits", "D-00000000001-PLAT"],
    ["a project the reader cannot see", "OPS-12"],
    ["lower case", "plat-12"],
    ["a longer word", "XPLAT-12"],
    ["a word that goes on", "PLAT-12abc"],
    ["an underscore", "PLAT-12_draft"],
    ["a hyphenated run", "PLAT-12-3"],
    ["a date", "PLAT-2026-12"],
    ["a run before", "x-PLAT-12"],
    ["a branch name", "feature/PLAT-12"],
    ["a web address", "https://example.com/PLAT-12"],
    ["an address without a scheme", "www.example.com/PLAT-12"],
    ["an e-mail address", "mailto:PLAT-12@example.com"],
    ["a code span", "`PLAT-12`"],
    ["a longer code span", "``see PLAT-12 ` here``"],
    ["a character encoding", "Saved as UTF-8 text"],
    ["a date standard", "Dates in ISO-8601 form"],
  ])("ignores %s", (_label, text) => {
    expect(labels(text)).toStrictEqual([]);
  });

  it.each([
    ["after punctuation", "(PLAT-12)", ["PLAT-12"]],
    ["at the end of a sentence", "Fixed in PLAT-12.", ["PLAT-12"]],
    ["next to an unclosed backtick", "`PLAT-12", ["PLAT-12"]],
    ["outside a code span", "`code` PLAT-12 `more`", ["PLAT-12"]],
    ["beside an address", "https://example.com PLAT-12", ["PLAT-12"]],
    ["other technical names", "UTF-16 and ISO-9001", ["UTF-16", "ISO-9001"]],
    [
      "several in one run",
      "PLAT-1,MOB-2;D-12345-MOB",
      ["PLAT-1", "MOB-2", "D-12345-MOB"],
    ],
    [
      "after a non-Latin letter only when separated",
      "ÉPLAT-1 é PLAT-2",
      ["PLAT-2"],
    ],
  ])("finds keys %s", (_label, text, found) => {
    expect(labels(text)).toStrictEqual(found);
  });
});

describe("codeSpanRanges", () => {
  it.each([
    ["no backticks", "plain", []],
    ["one span", "a `b` c", [[2, 5]]],
    ["a double span holding a single backtick", "``a ` b``", [[0, 9]]],
    ["an unmatched run", "a `b", []],
    [
      "two spans",
      "`a` and `b`",
      [
        [0, 3],
        [8, 11],
      ],
    ],
  ])("finds %s", (_label, text, ranges) => {
    expect(codeSpanRanges(text)).toStrictEqual(ranges);
  });
});

/** A text token's text, or a key token's before, label and after. */
function tokenParts(token: RefToken): string | string[] {
  if (token.type === "text") return token.text;

  return [token.before, token.ref.label, token.after];
}

describe("pull requests in text", () => {
  it("reads the short form and the address on GitHub as one key", () => {
    const text =
      "See marsh/tracker.web#42 (https://github.com/marsh/tracker.web/pull/42).";

    expect(findRefs(text, PATTERN)).toMatchObject([
      { kind: "pullRequest", key: "marsh/tracker.web#42", index: 4 },
      {
        kind: "pullRequest",
        key: "marsh/tracker.web#42",
        label: "https://github.com/marsh/tracker.web/pull/42",
      },
    ]);
  });

  it.each([
    "marsh#42",
    "marsh/tracker",
    "marsh/tracker#0",
    "marsh/tracker#42x",
    "marsh/tracker/more#42",
    "example.com/tracker#42",
    "`marsh/tracker#42`",
    "https://example.com/marsh/tracker/pull/42",
    "https://example.com/?to=https://github.com/marsh/tracker/pull/42",
    "https://github.com/marsh/tracker/pull/42/files",
    "https://github.com/marsh/tracker/pull/42#discussion_r1",
    "https://github.com/marsh/tracker/issues/42",
  ])("leaves %s as text", (text) => {
    expect(labels(text)).toStrictEqual([]);
  });

  it("keeps record keys out of a repository's name", () => {
    expect(labels("PLAT-12/web#3 and acme/PLAT-12#3")).toStrictEqual([
      "PLAT-12/web#3",
      "acme/PLAT-12#3",
    ]);
  });
});

describe("tokeniseRefs", () => {
  it("cuts text into runs and keys with the punctuation that touches them", () => {
    const tokens = tokeniseRefs("See (PLAT-12), and “MOB-3”.", PATTERN);

    expect(tokens.map((token) => tokenParts(token))).toStrictEqual([
      "See ",
      ["(", "PLAT-12", "),"],
      " and ",
      ["“", "MOB-3", "”."],
    ]);
  });

  it("splits punctuation between two keys that touch", () => {
    const tokens = tokeniseRefs("PLAT-1,(MOB-2)", PATTERN);

    expect(tokens.map((token) => tokenParts(token))).toStrictEqual([
      ["", "PLAT-1", ","],
      ["(", "MOB-2", ")"],
    ]);
  });

  it.each([
    ["plain text", "Nothing here"],
    [
      "keys and punctuation",
      "[PLAT-1]... see 'MOB-2'! «PLAT-DOC-4 revision 2»…",
    ],
    ["an empty string", ""],
  ])("gives back %s when joined", (_label, text) => {
    const joined = tokeniseRefs(text, PATTERN)
      .flatMap((token) => tokenParts(token))
      .join("");

    expect(joined).toBe(text);
  });

  it("gives no tokens for empty text and one for text without keys", () => {
    expect([
      tokeniseRefs("", PATTERN),
      tokeniseRefs("text", null),
    ]).toStrictEqual([[], [{ type: "text", text: "text" }]]);
  });
});

describe("refPath and refOpenLabel", () => {
  it.each([
    [
      { kind: "issue", key: "PLAT-12", revision: null },
      "/issues/PLAT-12",
      "Open PLAT-12",
    ],
    [
      { kind: "decision", key: "D-00042-PLAT", revision: null },
      "/decisions/D-00042-PLAT",
      "Open D-00042-PLAT",
    ],
    [
      { kind: "document", key: "PLAT-DOC-4", revision: null },
      "/documents/PLAT-DOC-4",
      "Open PLAT-DOC-4",
    ],
    [
      { kind: "document", key: "PLAT-DOC-4", revision: 2 },
      "/documents/PLAT-DOC-4?revision=2",
      "Open PLAT-DOC-4 revision 2",
    ],
    [
      { kind: "pullRequest", key: "marsh/tracker#42", revision: null },
      "https://github.com/marsh/tracker/pull/42",
      "Open pull request",
    ],
  ] as const)("routes %j", (ref, path, label) => {
    expect([refPath(ref), refOpenLabel(ref)]).toStrictEqual([path, label]);
  });
});

describe("linkRefs", () => {
  function tile(match: RefMatch): Node {
    const link = document.createElement("a");

    link.setAttribute(REF_KIND_ATTRIBUTE, match.kind);
    link.setAttribute("href", refPath(match));
    link.textContent = match.label;

    return link;
  }

  function linked(
    html: string,
    pattern: RefPattern | null = PATTERN,
  ): { html: string; placed: number } {
    const root = document.createElement("div");

    root.innerHTML = html;

    const placed = linkRefs(root, pattern, tile);

    return { html: root.innerHTML, placed };
  }

  it("replaces keys in text with tiles", () => {
    expect(linked("<p>See PLAT-12 and <em>MOB-3</em> now</p>")).toStrictEqual({
      html: '<p>See <a data-ref-kind="issue" href="/issues/PLAT-12">PLAT-12</a> and <em><a data-ref-kind="issue" href="/issues/MOB-3">MOB-3</a></em> now</p>',
      placed: 2,
    });
  });

  it("groups touching punctuation with the tile", () => {
    expect(linked("<p>Done (PLAT-12).</p>").html).toBe(
      `<p>Done <span class="${REF_GROUP_CLASS}">(<a data-ref-kind="issue" href="/issues/PLAT-12">PLAT-12</a>).</span></p>`,
    );
  });

  it("leaves a pull request and its punctuation free to wrap", () => {
    expect(linked("<p>Done (marsh/tracker#42).</p>").html).toBe(
      '<p>Done (<a data-ref-kind="pullRequest" href="https://github.com/marsh/tracker/pull/42">marsh/tracker#42</a>).</p>',
    );
  });

  it.each([
    ["a link", '<a href="/x">PLAT-12</a>'],
    ["inline code", "<code>PLAT-12</code>"],
    ["a code block", "<pre><code>PLAT-12</code></pre>"],
    ["a button", "<button>PLAT-12</button>"],
    ["keyboard text", "<kbd>PLAT-12</kbd>"],
    ["sample output", "<samp>PLAT-12</samp>"],
    ["a text area", "<textarea>PLAT-12</textarea>"],
    ["SVG text", "<svg><text>PLAT-12</text></svg>"],
    ["a placed tile", '<span data-ref-kind="issue">PLAT-12</span>'],
  ])("leaves keys inside %s alone", (_label, html) => {
    expect(linked(html)).toStrictEqual({ html, placed: 0 });
  });

  it("leaves elements the caller skips alone", () => {
    const root = document.createElement("p");

    root.innerHTML = '<span class="mention">@PLAT-1</span> PLAT-2';

    const placed = linkRefs(root, PATTERN, tile, (element) =>
      element.classList.contains("mention"),
    );

    expect([placed, root.querySelector(".mention")?.innerHTML]).toStrictEqual([
      1,
      "@PLAT-1",
    ]);
  });

  it("leaves text as text, never markup", () => {
    const root = document.createElement("p");

    root.append("<b>PLAT-12</b>");
    linkRefs(root, PATTERN, tile);

    expect(root.innerHTML).toBe(
      '&lt;b&gt;<a data-ref-kind="issue" href="/issues/PLAT-12">PLAT-12</a>&lt;/b&gt;',
    );
  });

  it("places nothing a second time or without a pattern", () => {
    const root = document.createElement("p");

    root.textContent = "PLAT-12";
    linkRefs(root, PATTERN, tile);

    expect([
      linkRefs(root, PATTERN, tile),
      linked("<p>PLAT-12</p>", null).placed,
    ]).toStrictEqual([0, 0]);
  });
});
