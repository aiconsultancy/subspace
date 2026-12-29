import { describe, expect, it } from "vitest";

import { workflows } from "@/mocks/fixtures/issues.ts";
import { summaryOf } from "@/mocks/handlers/issues-shapes.ts";
import { issueByKey } from "@/mocks/handlers/issues-store.ts";

import { buildIssueList, maxIndent, treeMarks } from "./tree.ts";

import type { IssueSummary } from "@/integrations/issues/types.ts";

function issue(key: string): IssueSummary {
  const record = issueByKey(key);

  if (!record) throw new Error(`No fixture ${key}`);

  return summaryOf(record);
}

function issues(...keys: string[]) {
  return keys.map((key) => issue(key));
}

const tracker = issues(
  "PLAT-1",
  "PLAT-2",
  "PLAT-3",
  "PLAT-4",
  "PLAT-5",
  "PLAT-6",
  "PLAT-31",
);

function rowKeys(list: ReturnType<typeof buildIssueList>) {
  return list.groups.map((group) => [
    group.name,
    group.rows.map((row) => `${"  ".repeat(row.depth)}${row.issue.identifier}`),
  ]);
}

describe("the issue tree", () => {
  it("nests sub-issues under their tracker in group order", () => {
    const list = buildIssueList(tracker, {
      showSubIssues: true,
      groupBy: "state",
      states: workflows["PLAT"],
    });

    expect(rowKeys(list)).toStrictEqual([
      [
        "In progress",
        [
          "PLAT-1",
          "  PLAT-4",
          "  PLAT-31",
          "  PLAT-3",
          "  PLAT-5",
          "  PLAT-6",
          "  PLAT-2",
        ],
      ],
    ]);
    expect(list.groups[0]?.count).toBe(1);
    expect(list.groups[0]?.rows[0]?.stem).toBe(true);
  });

  it("draws a tee for middle children and an elbow for the last", () => {
    const list = buildIssueList(tracker, {
      showSubIssues: true,
      groupBy: "state",
    });

    const [group] = list.groups;
    const rows = group?.rows;

    expect(rows?.[1]?.marks).toStrictEqual([
      { kind: "rail", level: 1 },
      { kind: "tee", level: 1 },
    ]);
    expect(rows?.at(-1)?.marks).toStrictEqual([{ kind: "elbow", level: 1 }]);
    expect(rows?.at(-1)?.nestedUnder?.identifier).toBe("PLAT-1");
  });

  it("keeps a sub-issue in its own group when its parent isn't listed", () => {
    const list = buildIssueList(issues("PLAT-5", "PLAT-31"), {
      showSubIssues: true,
      groupBy: "stateType",
      parents: new Map([
        [
          "00000000-0000-4000-8000-000000011001",
          {
            id: "00000000-0000-4000-8000-000000011001",
            identifier: "PLAT-1",
            title: "Live updates for the web app",
          },
        ],
      ]),
    });

    expect(list.groups.map((group) => group.name)).toStrictEqual([
      "In progress",
      "Todo",
    ]);
    expect(list.groups[0]?.rows[0]?.parent?.identifier).toBe("PLAT-1");
  });

  it("restarts open sub-issues of a closed parent in their own group", () => {
    const done = { ...issue("PLAT-1"), state: issue("PLAT-2").state };

    const list = buildIssueList([done, issue("PLAT-31"), issue("PLAT-2")], {
      showSubIssues: true,
      groupBy: "stateType",
    });

    const groups = list.groups.map((group) => [group.name, group.folded]);

    expect(groups).toStrictEqual([
      ["In progress", false],
      ["Done", true],
    ]);
    expect(list.groups[0]?.rows[0]?.depth).toBe(0);
    expect(list.groups[1]?.rows.map((row) => row.depth)).toStrictEqual([0, 1]);
  });

  it("leaves sub-issues out and counts them when they are hidden", () => {
    const list = buildIssueList(tracker, {
      showSubIssues: false,
      groupBy: "state",
    });

    expect(list.hiddenCount).toBe(6);
    expect(list.groups.flatMap((group) => group.rows)).toHaveLength(1);
  });

  it("expands one tracker when the global preference hides sub-issues", () => {
    const list = buildIssueList([...tracker, ...issues("PLAT-7", "PLAT-9")], {
      showSubIssues: false,
      trackerExpansion: new Map([[issue("PLAT-7").id, true]]),
      groupBy: "state",
    });

    expect(rowKeys(list)).toStrictEqual([
      ["In progress", ["PLAT-1", "PLAT-7", "  PLAT-9"]],
    ]);
    expect(list.hiddenCount).toBe(6);
    expect(list.groups[0]?.rows.map(({ expanded }) => expanded)).toStrictEqual([
      false,
      true,
      undefined,
    ]);
  });

  it("keeps a tracker's open sub-issue in the closed parent's group", () => {
    const done = { ...issue("PLAT-1"), state: issue("PLAT-2").state };

    const list = buildIssueList([done, issue("PLAT-31")], {
      showSubIssues: true,
      keepChildrenWithParents: true,
      groupBy: "stateType",
    });

    expect(rowKeys(list)).toStrictEqual([["Done", ["PLAT-1", "  PLAT-31"]]]);
    expect(list.groups[0]?.folded).toBe(true);
  });

  it("caps the indent", () => {
    expect(treeMarks(maxIndent, [false, false, false, false])).toStrictEqual([
      { kind: "elbow", level: maxIndent },
    ]);
    expect(treeMarks(0, [])).toStrictEqual([]);
  });
});
