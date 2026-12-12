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

describe("project evidence results", () => {
  it("uses the first page's summary and group directory", () => {
    const first = page("a", "b");
    const later = { ...page("c"), summary: { ...first.summary, entries: 9 } };

    expect(projectEvidenceResults({ pages: [first, later] })).toStrictEqual({
      summary: first.summary,
      rows: [],
      groups: first.groups.map((group) => ({ group, rows: [] })),
    });
  });
});
