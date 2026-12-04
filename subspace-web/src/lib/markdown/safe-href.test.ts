import { describe, expect, it } from "vitest";

import { escapeHtml, isExternalHref, safeHref } from "./safe-href.ts";

describe("safeHref", () => {
  it.each([
    ["https://example.com/a?b=1#c", "https://example.com/a?b=1#c"],
    ["HTTP://Example.com", "http://example.com/"],
    ["  https://example.com/  ", "https://example.com/"],
    ["mailto:team@example.com", "mailto:team@example.com"],
    ["/issues/PLAT-12", "/issues/PLAT-12"],
    [
      "/api/v1/issues/media/00000000-0000-4000-8000-000000000000",
      "/api/v1/issues/media/00000000-0000-4000-8000-000000000000",
    ],
    ["#notes", "#notes"],
  ])("keeps %j", (href, kept) => {
    expect(safeHref(href)).toBe(kept);
  });

  it.each([
    ["a script, whatever its case and spacing", " JavaScript:alert(1)"],
    ["a data URL", "data:text/html,hi"],
    ["a file", "file:///C:/a.txt"],
    ["a member", "member:00000000-0000-4000-8000-000000000000"],
    ["a protocol-relative URL", "//example.com/a"],
    ["a backslash path", "/\\example.com/a"],
    ["a path with a tab", "/iss\tues"],
    ["a path with a line break", "/a\nb"],
    ["a relative path", "issues/PLAT-12"],
    ["an FTP URL", "ftp://example.com/a"],
    ["nothing", ""],
    ["null", null],
    ["undefined", undefined],
  ])("refuses %s", (_label, href) => {
    expect(safeHref(href)).toBeNull();
  });
});

describe("isExternalHref", () => {
  it.each([
    ["https://example.com/a", "https://app.example.com", true],
    ["https://app.example.com/issues/PLAT-1", "https://app.example.com", false],
    ["https://app.example.com.evil.example/", "https://app.example.com", true],
    ["https://example.com/a", null, true],
    ["/issues/PLAT-1", "https://app.example.com", false],
    ["mailto:team@example.com", "https://app.example.com", false],
    ["#notes", null, false],
  ])("calls %j from %j external: %s", (href, origin, external) => {
    expect(isExternalHref(href, origin)).toBe(external);
  });
});

describe("escapeHtml", () => {
  it("escapes markup and both quotes", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
  });
});
