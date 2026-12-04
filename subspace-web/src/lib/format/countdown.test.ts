import { describe, expect, it } from "vitest";

import { formatRemaining } from "./countdown.ts";

describe("formatRemaining", () => {
  it.each([
    [86_400_000, "24 h 00 min"],
    [3_600_000, "1 h 00 min"],
    [3_599_000, "59 min 59 s"],
    [872_000, "14 min 32 s"],
    [60_000, "1 min 00 s"],
    [9000, "9 s"],
    [8100, "9 s"],
    [0, "0 s"],
    [-5000, "0 s"],
  ])("gives %d ms as %s", (milliseconds, expected) => {
    expect(formatRemaining(milliseconds)).toBe(expected);
  });
});
