import { describe, expect, it } from "vitest";

import { projectEvidenceResults } from "./results.ts";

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

describe("the project evidence result directory", () => {
  it("keeps the first page's directory and summary when a later directory differs", () => {
    const first = page("b", "d", "f");

    const result = projectEvidenceResults({
      pages: [first, page("a", "b", "d")],
    });

    expect(result?.snapshotChanged).toBe(true);
    expect(result?.summary).toBe(first.summary);
    expect(result?.groups.map(({ group }) => group.key)).toStrictEqual([
      "b",
      "d",
      "f",
    ]);
  });

  it("accepts separately decoded copies of the same snapshot", () => {
    const result = projectEvidenceResults({
      pages: [page("a", "b"), page("a", "b")],
    });

    expect(result?.snapshotChanged).toBe(false);
  });
});
