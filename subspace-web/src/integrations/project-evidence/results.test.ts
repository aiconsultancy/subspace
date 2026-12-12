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
  it("places new groups around and between known neighbours", () => {
    const result = projectEvidenceResults({
      pages: [
        page("b", "d", "f"),
        page("a", "b", "c", "d", "e"),
        page("g", "h"),
      ],
    });

    expect(result?.groups.map(({ group }) => group.key)).toStrictEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
      "g",
      "h",
    ]);
  });

  it("appends groups when later neighbours disagree with the known order", () => {
    const result = projectEvidenceResults({
      pages: [page("a", "b"), page("b", "c", "d", "a")],
    });

    expect(result?.groups.map(({ group }) => group.key)).toStrictEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });
});
