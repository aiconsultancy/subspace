import { describe, expect, it } from "vitest";

import {
  isInlineResource,
  isOpenableLink,
  sanitiseCss,
  sanitiseDocxDom,
} from "./docx-sanitiser.ts";

/** A detached element holding the markup, as docx-preview would draw it. */
function drawn(html: string): HTMLElement {
  const container = document.createElement("div");

  container.innerHTML = html;

  return container;
}

function sanitised(html: string): string {
  const container = drawn(html);

  sanitiseDocxDom(container);

  return container.innerHTML;
}

describe("sanitiseDocxDom", () => {
  it.each([
    ["a script", "<p>Text</p><script>alert(1)</script>", "<p>Text</p>"],
    [
      "a frame",
      '<iframe src="https://example.com/"></iframe><p>x</p>',
      "<p>x</p>",
    ],
    [
      "an object and an embed",
      '<object data="a.swf"></object><embed src="a.swf">',
      "",
    ],
    [
      "a form and its controls",
      '<form action="https://example.com/"><input name="a"><button>Go</button></form>',
      "",
    ],
    [
      "a base, link and meta",
      '<base href="https://example.com/"><link rel="stylesheet" href="https://example.com/a.css"><meta http-equiv="refresh" content="0;url=https://example.com/">',
      "",
    ],
    ["media", '<video src="a.mp4"></video><audio src="a.mp3"></audio>', ""],
    [
      "a template and noscript",
      "<template><p>a</p></template><noscript><p>b</p></noscript>",
      "",
    ],
    [
      "SVG animation and foreign objects",
      '<svg><animate attributeName="href" to="javascript:alert(1)"/><foreignObject><p>a</p></foreignObject></svg>',
      "<svg></svg>",
    ],
  ])("removes %s", (_label, html, result) => {
    expect(sanitised(html)).toBe(result);
  });

  it("removes event handlers and loading attributes", () => {
    expect(
      sanitised(
        '<p onclick="alert(1)" onmouseover="x()" class="docx">a</p><img src="data:image/gif;base64,AA==" srcset="https://example.com/a.gif 2x" onerror="x()">',
      ),
    ).toBe('<p class="docx">a</p><img src="data:image/gif;base64,AA==">');
  });

  it.each([
    [
      "a remote image",
      '<img src="https://example.com/track.gif" alt="a">',
      '<img alt="a">',
    ],
    ["a file image", '<img src="file:///C:/a.gif">', "<img>"],
    [
      "a data URL that is not an image",
      '<img src="data:text/html,<script>alert(1)</script>">',
      "<img>",
    ],
    [
      "an object URL",
      '<img src="blob:https://app.example.com/00000000-0000-4000-8000-000000000000">',
      '<img src="blob:https://app.example.com/00000000-0000-4000-8000-000000000000">',
    ],
    [
      "an inline image",
      '<img src="data:image/jpeg;base64,AA==">',
      '<img src="data:image/jpeg;base64,AA==">',
    ],
    [
      "a background attribute",
      '<table background="https://example.com/a.gif"></table>',
      "<table></table>",
    ],
  ])("handles %s", (_label, html, result) => {
    expect(sanitised(html)).toBe(result);
  });

  it.each([
    [
      "a web link",
      '<a href="https://example.com/">a</a>',
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">a</a>',
    ],
    [
      "an e-mail link",
      '<a href="mailto:team@example.com">a</a>',
      '<a href="mailto:team@example.com" target="_blank" rel="noopener noreferrer">a</a>',
    ],
    [
      "a bookmark in the document",
      '<a href="#_Toc1" target="_top">a</a>',
      '<a href="#_Toc1">a</a>',
    ],
    ["a script link", '<a href="javascript:alert(1)">a</a>', "<a>a</a>"],
    [
      "a script link hidden by case and whitespace",
      '<a href=" JaVa&#x09;Script:alert(1)" target="_self">a</a>',
      "<a>a</a>",
    ],
    ["a data link", '<a href="data:text/html,hi">a</a>', "<a>a</a>"],
    ["a file link", '<a href="file:///C:/secret.txt">a</a>', "<a>a</a>"],
    ["an empty bookmark", '<a href="#">a</a>', "<a>a</a>"],
  ])("handles %s", (_label, html, result) => {
    expect(sanitised(html)).toBe(result);
  });

  it("disables SVG links that use xlink", () => {
    const container = drawn(
      '<svg><a xlink:href="javascript:alert(1)"><text>a</text></a></svg>',
    );

    const link = container.querySelector("a");

    const xlinkHref = () =>
      link?.getAttributeNS("http://www.w3.org/1999/xlink", "href");

    const before = xlinkHref();

    sanitiseDocxDom(container);

    expect([before, xlinkHref()]).toStrictEqual([
      expect.stringContaining("alert(1)"),
      null,
    ]);
  });

  it("cleans style attributes and style elements", () => {
    const html = sanitised(
      '<style>@import url("https://example.com/a.css"); .a { background: url(https://example.com/a.gif) }</style><p style="background-image: url(\'https://example.com/b.gif\'); color: red">a</p>',
    );

    expect(html).toBe(
      '<style> .a { background: none }</style><p style="background-image: none; color: red">a</p>',
    );
  });

  it("cleans the element it is given", () => {
    const container = drawn("<p>a</p>");

    container.setAttribute("onclick", "alert(1)");
    sanitiseDocxDom(container);

    expect(container.hasAttribute("onclick")).toBe(false);
  });

  it("reports what it removed", () => {
    const report = sanitiseDocxDom(
      drawn(
        '<script></script><p onclick="x()"><a href="javascript:x()">a</a><iframe><p>inner</p></iframe></p>',
      ),
    );

    expect(report).toStrictEqual({
      removedElements: 2,
      removedAttributes: 1,
      disabledLinks: 1,
    });
  });

  it("works on a whole document", () => {
    const page = new DOMParser().parseFromString(
      '<html><head><script>x()</script></head><body onload="x()"><p>a</p></body></html>',
      "text/html",
    );

    sanitiseDocxDom(page);

    expect([
      page.querySelector("script"),
      page.body.getAttribute("onload"),
    ]).toStrictEqual([null, null]);
  });
});

describe("sanitiseCss", () => {
  it.each([
    [
      "an import",
      '@import "https://example.com/a.css"; p { color: red }',
      " p { color: red }",
    ],
    [
      "a remote URL",
      "p { background: url(https://example.com/a.gif) }",
      "p { background: none }",
    ],
    [
      "a protocol-relative URL",
      "p { background: url(//example.com/a.gif) }",
      "p { background: none }",
    ],
    [
      "an inline URL",
      "p { background: url(data:image/gif;base64,AA==) }",
      "p { background: url(data:image/gif;base64,AA==) }",
    ],
    [
      "an expression",
      "p { width: expression(alert(1)) }",
      "p { width: invalid(alert(1)) }",
    ],
    [
      "an image set",
      "p { background: image-set('https://example.com/a.gif' 1x) }",
      "p { background: invalid('https://example.com/a.gif' 1x) }",
    ],
    [
      "a binding",
      "p { -moz-binding: url(https://example.com/a.xml); behavior: url(a.htc) }",
      "p { invalid: none; invalid: none }",
    ],
    ["plain CSS", "p { color: red; margin: 0 }", "p { color: red; margin: 0 }"],
  ])("handles %s", (_label, css, result) => {
    expect(sanitiseCss(css)).toBe(result);
  });

  it.each([
    [
      "an escaped URL",
      String.raw`p { background: \75 rl(https://example.com/a.gif) }`,
    ],
    ["an escaped import", String.raw`@\69mport "https://example.com/a.css";`],
    ["an escaped expression", String.raw`p { width: expr\65 ssion(alert(1)) }`],
  ])("drops CSS that hides %s behind escapes", (_label, css) => {
    expect(sanitiseCss(css)).toBe("");
  });

  it("keeps harmless escapes", () => {
    const css = String.raw`p::before { content: "\201C" }`;

    expect(sanitiseCss(css)).toBe(css);
  });
});

describe("URL checks", () => {
  it.each([
    ["https://example.com/", true],
    ["HTTP://example.com/", true],
    ["mailto:team@example.com", true],
    [" javascript:alert(1)", false],
    ["data:text/html,a", false],
    ["/relative", false],
  ])("calls %j openable: %s", (href, openable) => {
    expect(isOpenableLink(href)).toBe(openable);
  });

  it.each([
    ["data:image/gif;base64,AA==", true],
    ["DATA:IMAGE/svg+xml,<svg/>", true],
    ["blob:https://app.example.com/00000000-0000-4000-8000-000000000000", true],
    ["#section", true],
    ["data:text/html,a", false],
    ["https://example.com/a.gif", false],
    ["a.gif", false],
  ])("calls %j inline: %s", (url, inline) => {
    expect(isInlineResource(url)).toBe(inline);
  });
});
