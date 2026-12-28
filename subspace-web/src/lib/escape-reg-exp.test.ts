import { describe, expect, it } from "vitest";

import { escapeRegExp } from "./escape-reg-exp.ts";

describe("text in a regular expression", () => {
  it("matches just itself, whatever characters it has", () => {
    const text = String.raw`^a.b*c+d?(e)[f]{2}|g\h/i-j$`;

    expect(new RegExp(`^${escapeRegExp(text)}$`, "u").test(text)).toBe(true);
    expect(new RegExp(escapeRegExp("a.b"), "u").test("axb")).toBe(false);
  });
});
