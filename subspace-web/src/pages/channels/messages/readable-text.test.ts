import { describe, expect, it } from "vitest";

import { readableText } from "./readable-text.ts";

describe("readableText", () => {
  it("drops formatting, control characters and what shows nothing", () => {
    expect(readableText("\u0002Ready\u000F to\u0007 go\u200B\uFEFF")).toBe(
      "Ready to go",
    );
  });

  it("drops what turns the direction of the text", () => {
    expect(readableText("invoice\u202Egpj.exe\u2066")).toBe("invoicegpj.exe");
  });

  it("keeps new lines, tabs and the joiners inside an emoji", () => {
    expect(readableText("one\n\ttwo 👩🏽‍🚀 a\u200Db")).toBe("one\n\ttwo 👩🏽‍🚀 ab");
  });
});
