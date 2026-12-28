import { describe, expect, it } from "vitest";

import { backoffMs } from "./backoff.ts";

describe("the wait before another attempt", () => {
  it("is twice as long after each failure, up to the longest", () => {
    const waits = [0, 1, 2, 9].map((failures) =>
      backoffMs(failures, 30_000, () => 0.5),
    );

    expect(waits).toStrictEqual([1000, 2000, 4000, 30_000]);
  });

  it("varies by a fifth either way", () => {
    expect(backoffMs(0, 30_000, () => 0)).toBe(800);
    expect(backoffMs(0, 30_000, () => 1)).toBe(1200);
  });
});
