import { describe, expect, it } from "vitest";

import { sameEvidenceSnapshot } from "./results.ts";

import type { ProjectEvidence } from "./types.ts";

function page(...keys: string[]): ProjectEvidence {
  return {
    groups: keys.map((key) => ({
      key,
      tracker: null,
      milestone: null,
      issuesWithEvidence: 0,
      issuesTotal: 0,
    })),
    summary: { issuesWithEvidence: 0, entries: 0, completedWithoutEvidence: 0 },
    items: [],
    nextCursor: null,
  };
}

describe("the project evidence snapshot", () => {
  it("rejects a different directory", () => {
    expect(sameEvidenceSnapshot(page("b", "d", "f"), page("a", "b", "d"))).toBe(
      false,
    );
  });

  it("accepts separately decoded copies of the same snapshot", () => {
    expect(sameEvidenceSnapshot(page("a", "b"), page("a", "b"))).toBe(true);
  });
});
