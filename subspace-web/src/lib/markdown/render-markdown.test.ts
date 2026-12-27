import { describe, expect, it } from "vitest";

import { compileRefPattern } from "@/lib/refs/ref-pattern.ts";

import { sharedMarkdownParser } from "./markdown-parser.ts";
import { renderMarkdown } from "./render-markdown.ts";
import { sanitiseMarkdownHtml } from "./sanitise.ts";

import type { RenderMarkdownOptions } from "./render-markdown.ts";

const ORIGIN = "https://app.example.com";
const MEMBER = "00000000-0000-4000-8000-000000000001";
const OTHER_MEMBER = "00000000-0000-4000-8000-000000000002";
const MEDIA = "/api/v1/issues/media/00000000-0000-4000-8000-000000000003";

const ATTACHMENT =
  "/api/v1/issues/attachments/00000000-0000-4000-8000-000000000004";

const PATTERN = compileRefPattern(["PLAT", "MOB"]);

function html(source: string, options: RenderMarkdownOptions = {}): string {
  return renderMarkdown(source, { origin: ORIGIN, ...options }).html;
}

describe("project attachments in Markdown", () => {
  it("opens a relative project file in the viewer and leaves other origins alone", () => {
    const url = "/api/v1/projects/PLAT/attachments/ATT-fixture/content";
    const source = `[Project brief](${url}) [Other file](https://example.test${url})`;
    const rendered = renderMarkdown(source);

    expect(rendered.files).toStrictEqual([
      { url, name: "Project brief", image: false },
    ]);
    expect(rendered.html).toContain('data-file-index="0"');
  });
});

describe("renderMarkdown", () => {
  it.each([
    ["nothing", null],
    ["undefined", undefined],
    ["blank text", "  \n "],
  ])("renders %s as nothing", (_label, source) => {
    expect(renderMarkdown(source)).toStrictEqual({
      html: "",
      mentions: [],
      references: [],
      files: [],
    });
  });

  it("renders GitHub-flavoured Markdown", () => {
    expect(
      html("**Bold** _em_ ~~gone~~ `code`\n\n| A | B |\n|:--|--:|\n| 1 | 2 |"),
    ).toBe(
      '<p><strong>Bold</strong> <em>em</em> <del>gone</del> <code>code</code></p>\n<table>\n<thead>\n<tr>\n<th align="left">A</th>\n<th align="right">B</th>\n</tr>\n</thead>\n<tbody><tr>\n<td align="left">1</td>\n<td align="right">2</td>\n</tr>\n</tbody></table>\n',
    );
  });

  it("keeps single line breaks as spaces", () => {
    expect(html("one\ntwo")).toBe("<p>one\ntwo</p>\n");
  });

  it.each([
    ["# One", "<h3>One</h3>\n"],
    ["## Two", "<h4>Two</h4>\n"],
    ["### Three", "<h5>Three</h5>\n"],
    ["#### Four", "<h6>Four</h6>\n"],
    ["###### Six", "<h6>Six</h6>\n"],
    ["Setext\n===", "<h3>Setext</h3>\n"],
  ])("moves %j down two levels", (source, rendered) => {
    expect(html(source)).toBe(rendered);
  });

  it.each([
    [
      "a script",
      "<script>alert(1)</script>",
      "&lt;script&gt;alert(1)&lt;/script&gt;",
    ],
    [
      "an image with a handler",
      '<img src=x onerror="alert(1)">',
      '&lt;img src=x onerror="alert(1)"&gt;',
    ],
    [
      "inline markup",
      "Hello <b>bold</b>",
      "<p>Hello &lt;b&gt;bold&lt;/b&gt;</p>",
    ],
    ["a comment", "<!-- hidden -->", "&lt;!-- hidden --&gt;"],
  ])("shows raw HTML as text: %s", (_label, source, rendered) => {
    expect(html(source).trim()).toBe(rendered);
  });

  it("escapes code", () => {
    expect(html("```js\nconst a = '<b>';\n```")).toBe(
      "<pre><code class=\"language-js\">const a = '&lt;b&gt;';\n</code></pre>\n",
    );
  });
});

describe("links", () => {
  it.each([
    [
      "another site",
      "[a](https://example.com/x)",
      '<a href="https://example.com/x" target="_blank" rel="noopener noreferrer">a</a>',
    ],
    [
      "the app's own origin",
      "[a](https://app.example.com/issues/PLAT-1)",
      '<a href="https://app.example.com/issues/PLAT-1">a</a>',
    ],
    ["an app path", "[a](/projects/PLAT)", '<a href="/projects/PLAT">a</a>'],
    ["a place in the page", "[a](#notes)", '<a href="#notes">a</a>'],
    [
      "e-mail",
      "[a](mailto:team@example.com)",
      '<a href="mailto:team@example.com">a</a>',
    ],
    [
      "a title",
      '[a](https://example.com "Example")',
      '<a href="https://example.com/" title="Example" target="_blank" rel="noopener noreferrer">a</a>',
    ],
    [
      "an autolink",
      "<https://example.com>",
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">https://example.com</a>',
    ],
    [
      "a bare web address",
      "see https://example.com/a",
      'see <a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a>',
    ],
    [
      "a script",
      "[a](javascript:alert(1))",
      '<span class="markdown-blocked-link">a</span>',
    ],
    [
      "a data URL",
      "[a](data:text/html,hi)",
      '<span class="markdown-blocked-link">a</span>',
    ],
    [
      "a protocol-relative URL",
      "[a](//example.com)",
      '<span class="markdown-blocked-link">a</span>',
    ],
    [
      "a member link",
      `[a](member:${MEMBER})`,
      '<span class="markdown-blocked-link">a</span>',
    ],
  ])("renders a link to %s", (_label, source, rendered) => {
    expect(html(source)).toBe(`<p>${rendered}</p>\n`);
  });

  it("opens every web link in a new tab without an origin", () => {
    expect(html("[a](https://app.example.com/x)", { origin: null })).toContain(
      'target="_blank"',
    );
  });
});

describe("images", () => {
  it.each([
    [
      "an issue file",
      `![Diagram](${MEDIA})`,
      `<img class="markdown-file-image" data-file-src="${MEDIA}" alt="Diagram" data-file-index="0">`,
    ],
    [
      "an issue file without alt text",
      `![](${MEDIA})`,
      `<img class="markdown-file-image" data-file-src="${MEDIA}" alt="Image" data-file-index="0">`,
    ],
    [
      "a malformed embedded image reference",
      "![x](nett-media:../attachments/example)",
      '<span class="markdown-image-link">[Image: x]</span>',
    ],
    [
      "a legacy reference with an uppercase UUID",
      "![Diagram](nett-media:00000000-0000-4000-8000-00000000000F)",
      '<img class="markdown-file-image" data-file-src="/api/v1/issues/media/00000000-0000-4000-8000-00000000000f" alt="Diagram" data-file-index="0">',
    ],
    [
      "a noncanonical media UUID",
      "![x](subspace-media:00000000-0000-4000-8000-00000000000F)",
      '<span class="markdown-image-link">[Image: x]</span>',
    ],
    [
      "another site's image",
      "![Chart](https://example.com/chart.gif)",
      '<a class="markdown-image-link" href="https://example.com/chart.gif" target="_blank" rel="noopener noreferrer">[Image: Chart]</a>',
    ],
    [
      "a script",
      "![x](javascript:alert(1))",
      '<span class="markdown-image-link">[Image: x]</span>',
    ],
    [
      "a data URL",
      "![x](data:image/gif;base64,AA==)",
      '<span class="markdown-image-link">[Image: x]</span>',
    ],
  ])(
    "renders an image of %s without loading it",
    (_label, source, rendered) => {
      expect(html(source)).toBe(`<p>${rendered}</p>\n`);
    },
  );

  it("can show issue-file images as links to the viewer", () => {
    expect(html(`![Diagram](${MEDIA})`, { fileImages: "link" })).toBe(
      `<p><a class="markdown-image-link" href="${MEDIA}" data-file-index="0">[Image: Diagram]</a></p>\n`,
    );
  });
});

describe("task lists", () => {
  it("renders boxes as labelled marks, not controls", () => {
    expect(html("- [x] Done\n- [ ] Open")).toBe(
      '<ul>\n<li><span class="markdown-task markdown-task-done" role="img" aria-label="Done">✓</span> Done</li>\n<li><span class="markdown-task" role="img" aria-label="Not done"></span> Open</li>\n</ul>\n',
    );
  });
});

describe("mentions", () => {
  it("shows a mention as its label and lists it", () => {
    const rendered = renderMarkdown(
      `Thanks @[Robin Example](member:${MEMBER.toUpperCase()})!`,
      { origin: ORIGIN },
    );

    expect(rendered).toStrictEqual(
      expect.objectContaining({
        html: `<p>Thanks <span class="mention" data-member-id="${MEMBER}">@Robin Example</span>!</p>\n`,
        mentions: [{ memberId: MEMBER, label: "Robin Example" }],
      }),
    );
  });

  it("lists each person once, in order", () => {
    const rendered = renderMarkdown(
      `@[B](member:${OTHER_MEMBER}) @[A](member:${MEMBER}) @[B again](member:${OTHER_MEMBER})`,
    );

    expect(rendered.mentions).toStrictEqual([
      { memberId: OTHER_MEMBER, label: "B" },
      { memberId: MEMBER, label: "A" },
    ]);
  });

  it.each([
    ["an id that is not one", "@[A](member:123)"],
    ["a label with a line break", `@[A\nB](member:${MEMBER})`],
    ["a mention in code", `\`@[A](member:${MEMBER})\``],
    ["an escaped label", `@[<b>x</b>](member:${MEMBER})`],
  ])("does not render HTML for %s", (_label, source) => {
    expect(html(source)).not.toMatch(/<b>|href="member:/u);
  });

  it("escapes a mention's label", () => {
    expect(html(`@[<i>A</i>](member:${MEMBER})`)).toContain(
      "@&lt;i&gt;A&lt;/i&gt;",
    );
  });
});

describe("references", () => {
  it("marks keys for tiles and lists them once", () => {
    const rendered = renderMarkdown(
      "PLAT-12 blocks (MOB-3), see PLAT-12 and PLAT-DOC-4 revision 2.",
      { refPattern: PATTERN },
    );

    expect(rendered).toStrictEqual(
      expect.objectContaining({
        html: '<p><span data-ref-kind="issue" data-ref-key="PLAT-12">PLAT-12</span> blocks <span class="ref-group">(<span data-ref-kind="issue" data-ref-key="MOB-3">MOB-3</span>),</span> see <span data-ref-kind="issue" data-ref-key="PLAT-12">PLAT-12</span> and <span class="ref-group"><span data-ref-kind="document" data-ref-key="PLAT-DOC-4" data-ref-revision="2">PLAT-DOC-4 revision 2</span>.</span></p>\n',
        references: [
          { kind: "issue", key: "PLAT-12", projectKey: "PLAT", revision: null },
          { kind: "issue", key: "MOB-3", projectKey: "MOB", revision: null },
          {
            kind: "document",
            key: "PLAT-DOC-4",
            projectKey: "PLAT",
            revision: 2,
          },
        ],
      }),
    );
  });

  it.each([
    ["code", "`PLAT-12`"],
    ["a code block", "```\nPLAT-12\n```"],
    ["link text", "[PLAT-12](https://example.com)"],
    ["a mention", `@[PLAT-12](member:${MEMBER})`],
    ["a project the reader cannot open", "OPS-1"],
  ])("leaves keys in %s as text", (_label, source) => {
    expect(
      renderMarkdown(source, { refPattern: PATTERN }).references,
    ).toStrictEqual([]);
  });

  it("marks a pull request's bare address, but no other link to it", () => {
    const address = "https://github.com/marsh/tracker/pull/42";

    const rendered = renderMarkdown(`${address} or [the fix](${address})`, {
      refPattern: PATTERN,
    });

    const link = `<a href="${address}" target="_blank" rel="noopener noreferrer"`;

    expect(rendered.html).toBe(
      `<p>${link} data-ref-kind="pullRequest" data-ref-key="marsh/tracker#42">${address}</a> or ${link}>the fix</a></p>\n`,
    );
  });

  it("leaves keys as text without a pattern", () => {
    expect(html("PLAT-12")).toBe("<p>PLAT-12</p>\n");
  });
});

describe("issue files", () => {
  it("numbers the linked and shown files, each once, in order", () => {
    const rendered = renderMarkdown(
      `[Plan.docx](${ATTACHMENT}) ![Diagram](${MEDIA}) [again](${ATTACHMENT}) [elsewhere](https://example.com/a.docx)`,
      { origin: ORIGIN },
    );

    expect(rendered).toStrictEqual(
      expect.objectContaining({
        html: `<p><a href="${ATTACHMENT}" data-file-index="0">Plan.docx</a> <img class="markdown-file-image" data-file-src="${MEDIA}" alt="Diagram" data-file-index="1"> <a href="${ATTACHMENT}" data-file-index="0">again</a> <a href="https://example.com/a.docx" target="_blank" rel="noopener noreferrer">elsewhere</a></p>\n`,
        files: [
          { url: ATTACHMENT, name: "Plan.docx", image: false },
          { url: MEDIA, name: "Diagram", image: true },
        ],
      }),
    );
  });

  it.each([
    [
      "an image link",
      `![Chart](${MEDIA})`,
      { fileImages: "link" as const },
      "Chart",
    ],
    [
      "a link without text",
      `[](${ATTACHMENT})`,
      {},
      "00000000-0000-4000-8000-000000000004",
    ],
    [
      "an image without alt text",
      `![](${MEDIA})`,
      {},
      "00000000-0000-4000-8000-000000000003",
    ],
    ["an image whose alt text is “Image”", `![Image](${MEDIA})`, {}, "Image"],
    [
      "an image link whose alt text is “Image”",
      `![Image](${MEDIA})`,
      { fileImages: "link" as const },
      "Image",
    ],
    [
      "an image link without alt text",
      `![](${MEDIA})`,
      { fileImages: "link" as const },
      "00000000-0000-4000-8000-000000000003",
    ],
  ])("names the file of %s", (_label, source, options, name) => {
    expect(
      renderMarkdown(source, options).files.map((file) => file.name),
    ).toStrictEqual([name]);
  });
});

describe("the shared parser", () => {
  it("builds one parser per set of options", () => {
    const inline = { origin: ORIGIN, fileImages: "inline" } as const;

    expect(sharedMarkdownParser(inline)).toBe(
      sharedMarkdownParser({ ...inline }),
    );
    expect(sharedMarkdownParser(inline)).not.toBe(
      sharedMarkdownParser({ ...inline, fileImages: "link" }),
    );
  });

  it("leaves no file names in the HTML", () => {
    expect(html(`![Chart](${MEDIA})`, { fileImages: "link" })).toBe(
      `<p><a class="markdown-image-link" href="${MEDIA}" data-file-index="0">[Image: Chart]</a></p>\n`,
    );
  });
});

describe("sanitiseMarkdownHtml", () => {
  function sanitised(markup: string): string {
    const container = document.createElement("div");

    container.append(sanitiseMarkdownHtml(markup));

    return container.innerHTML;
  }

  it.each([
    ["a script", "<p>a</p><script>alert(1)</script>", "<p>a</p>"],
    ["a handler", '<p onclick="alert(1)">a</p>', "<p>a</p>"],
    ["a style", '<p style="color: red">a</p>', "<p>a</p>"],
    ["a frame", '<iframe src="https://example.com"></iframe>', ""],
    ["a form", "<form><input></form>", ""],
    ["a heading the parser never writes", "<h1>a</h1>", "a"],
    ["a script link", '<a href="javascript:alert(1)">a</a>', "<a>a</a>"],
    ["a protocol-relative link", '<a href="//example.com">a</a>', "<a>a</a>"],
    ["an image with a source", '<img src="https://example.com/a.gif">', ""],
    [
      "an image of another site in the file attribute",
      '<img data-file-src="https://example.com/a.gif">',
      "",
    ],
    [
      "an unknown data attribute",
      '<span data-x="1">a</span>',
      "<span>a</span>",
    ],
  ])("removes %s", (_label, markup, result) => {
    expect(sanitised(markup)).toBe(result);
  });

  it("keeps what the parser writes", () => {
    const markup = `<p><a href="/a" title="t" target="_blank" rel="noopener noreferrer">a</a><span class="mention" data-member-id="${MEMBER}">@A</span><img class="markdown-file-image" data-file-src="${MEDIA}" alt="A"></p><ol start="3"><li><span class="markdown-task" role="img" aria-label="Done">✓</span></li></ol>`;

    expect(sanitised(markup)).toBe(markup);
  });
});
