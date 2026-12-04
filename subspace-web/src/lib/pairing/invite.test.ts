import { describe, expect, it } from "vitest";

import {
  defaultLabel,
  labelMaxLength,
  normaliseLabel,
  readInvite,
} from "./invite.ts";

const body = "EXAMPLE".repeat(9).concat("x");
const invite = `spair1.${body}`;

describe("readInvite", () => {
  it("accepts an invite's shape", () => {
    expect(invite).toHaveLength(71);
    expect(readInvite(invite)).toBe(invite);
    expect(readInvite(`spair1.${"A-_z09".repeat(10)}abcd`)).toBeDefined();
  });

  it("drops surrounding and wrapped-line whitespace", () => {
    expect(readInvite(`  ${invite}\n`)).toBe(invite);
    expect(readInvite(`${invite.slice(0, 30)}\n  ${invite.slice(30)}`)).toBe(
      invite,
    );
  });

  it.each([
    ["an empty field", ""],
    ["another version", `spair2.${body}`],
    ["no prefix", body],
    ["a short body", invite.slice(0, -1)],
    ["a long body", `${invite}A`],
    ["padding", `${invite.slice(0, -1)}=`],
    ["standard base64", `${invite.slice(0, -1)}+`],
    ["upper-case prefix", `SPAIR1.${body}`],
  ])("refuses %s", (_, text) => {
    expect(readInvite(text)).toBeUndefined();
  });
});

describe("normaliseLabel", () => {
  it("trims and folds whitespace and control characters to one line", () => {
    expect(normaliseLabel("  Desk \n laptop\t\u0007 ")).toBe("Desk laptop");
    expect(normaliseLabel("a\u007fb")).toBe("a b");
  });

  it("gives null for nothing", () => {
    expect(normaliseLabel("")).toBeNull();
    expect(normaliseLabel(" \n\t ")).toBeNull();
  });

  it("keeps at most the API's limit", () => {
    const label = normaliseLabel(`${"x".repeat(labelMaxLength - 1)} yz`);

    expect(label).toHaveLength(labelMaxLength - 1);
    expect(normaliseLabel("é".repeat(200))).toHaveLength(labelMaxLength);
  });
});

describe("defaultLabel", () => {
  it.each([
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0",
      "MacIntel",
      "Firefox on macOS",
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
      "Win32",
      "Edge on Windows",
    ],
    [
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
      "Linux x86_64",
      "Chrome on Linux",
    ],
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      "iPhone",
      "Safari on iPhone",
    ],
    ["Something/1.0", "", "Browser"],
  ])("names %s", (userAgent, platform, expected) => {
    expect(defaultLabel({ userAgent, platform })).toBe(expected);
  });
});
