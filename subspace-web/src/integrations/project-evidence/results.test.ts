import { describe, expect, it } from "vitest";

import { call } from "@/test/mock-requests.ts";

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

async function firstEvidenceRow() {
  const { body } = await call<ProjectEvidence>("/projects/PLAT/evidence");
  const [row] = body.items;

  if (row === undefined) throw new Error("Missing evidence row.");

  return row;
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

  it("keeps the last row for an issue, including its new group", async () => {
    const row = await firstEvidenceRow();
    const first = { ...page("a", "b"), items: [{ ...row, groupKey: "a" }] };
    const renamed = { ...row, title: "Updated title", groupKey: "b" };

    const result = projectEvidenceResults({
      pages: [first, { ...first, items: [renamed] }],
    });

    expect(result?.rows).toStrictEqual([renamed]);
    expect(result?.groups.map(({ rows }) => rows)).toStrictEqual([
      [],
      [renamed],
    ]);
  });
});
