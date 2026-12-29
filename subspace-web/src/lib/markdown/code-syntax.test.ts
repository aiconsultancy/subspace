import { describe, expect, it } from "vitest";

import { codeSpans } from "./code-syntax.ts";

describe("codeSpans", () => {
  it.each([
    ["ts", 'const text: string = "<b>📝</b>";'],
    ["javascript", "let count = 3;"],
    ["json", '{"count": 3}'],
    ["python", 'print("ok")'],
    ["rust", "fn main() {}"],
  ])("highlights %s with no change to text or offsets", (language, source) => {
    const spans = codeSpans(source, language);
    expect(spans?.some(({ style }) => style !== "")).toBe(true);
    expect(spans?.map(({ text }) => text).join("")).toBe(source);
    expect(
      spans?.every(({ text, start }) => source.startsWith(text, start)),
    ).toBe(true);
  });

  it("leaves unsupported languages and large files as plain text", () => {
    expect(codeSpans("unknown", "custom")).toBeNull();
    expect(codeSpans("let n = 1;\n".repeat(5000), "ts")).toBeNull();
  });
});
