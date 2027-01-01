import { describe, expect, it } from "vitest";

import { workflows } from "@/mocks/fixtures/issues.ts";
import { detailOf } from "@/mocks/handlers/issues-shapes.ts";
import { issueByKey } from "@/mocks/handlers/issues-store.ts";

import {
  describeActivity,
  describeEntry,
  joinClauses,
  loggedDecisionIds,
} from "./activity.ts";
import { assigneeChoices, ownerChoices, parentChoices } from "./choices.ts";
import { changeFor, editableFields } from "./properties.ts";
import {
  activeFilterCount,
  allFilterFields,
  applicableFilters,
  isFiltered,
  myIssuesFilterFields,
  myIssuesQuery,
  noFilters,
  projectIssuesQuery,
  readView,
} from "./query.ts";
import { stepsFor } from "./workflow.ts";

import type {
  ActivityEntry,
  IssueDetail,
} from "@/integrations/issues/types.ts";

function detail(key: string): IssueDetail {
  const record = issueByKey(key);

  if (!record) throw new Error(`No fixture ${key}`);

  return detailOf(record);
}

const platform = workflows["PLAT"] ?? [];

describe("issue queries", () => {
  it("reads unknown views safely", () => {
    expect(readView("board")).toBe("all");
    expect(readView("backlog")).toBe("backlog");
  });

  it("asks for the tab's issues, trimming the search", () => {
    const filters = { ...noFilters, q: "  stream  " };

    expect(myIssuesQuery("following", filters)).toStrictEqual({
      q: "stream",
      order: "priority",
      subscribed: "true",
    });
  });

  it("asks for the owner on project issues and on every tab of My issues but I own", () => {
    const filters = { ...noFilters, owner: ["user-2"] };

    expect(projectIssuesQuery("PLAT", "all", filters).owner).toStrictEqual([
      "user-2",
    ]);
    expect(myIssuesQuery("assigned", filters)).toStrictEqual({
      order: "priority",
      assignee: ["me"],
      owner: ["user-2"],
    });
    expect(
      myIssuesQuery(
        "owned",
        applicableFilters(filters, myIssuesFilterFields("owned")),
      ),
    ).toStrictEqual({
      order: "priority",
      owner: ["me"],
    });
  });

  it("blanks the filters a list does not offer, so they neither count nor narrow", () => {
    const filters = { ...noFilters, owner: ["none"], assignee: ["me"] };

    const following = applicableFilters(
      filters,
      myIssuesFilterFields("following"),
    );

    const owned = applicableFilters(filters, myIssuesFilterFields("owned"));

    expect(applicableFilters(filters, allFilterFields)).toStrictEqual(filters);
    expect(activeFilterCount(filters)).toBe(2);
    expect(following).toStrictEqual({ ...filters, assignee: undefined });
    expect(activeFilterCount(following)).toBe(1);
    expect(isFiltered(owned)).toBe(false);
  });

  it("keeps the backlog's manual order and the active state types", () => {
    expect(projectIssuesQuery("PLAT", "backlog", noFilters)).toMatchObject({
      project: "PLAT",
      order: "manual",
      stateType: ["backlog"],
    });
    expect(
      projectIssuesQuery("PLAT", "active", noFilters).stateType,
    ).toStrictEqual(["unstarted", "started"]);
    expect(projectIssuesQuery("PLAT", "done", noFilters)).toStrictEqual({
      project: "PLAT",
      order: "priority",
      stateType: ["completed"],
    });
    expect(projectIssuesQuery("PLAT", "all", noFilters)).not.toHaveProperty(
      "stateType",
    );
  });
});

describe("the state steps", () => {
  it("marks past, current and later steps and hides cancelled ones", () => {
    const steps = stepsFor(platform, detail("PLAT-31").state);

    expect(steps.map((step) => `${step.name}:${step.status}`)).toStrictEqual([
      "Triage:past",
      "Backlog:past",
      "Todo:past",
      "In progress:current",
      "In review:later",
      "Done:later",
    ]);
  });

  it("shows a cancelled state only when the issue is in it", () => {
    const steps = stepsFor(platform, detail("PLAT-15").state);

    expect(steps.at(-1)).toMatchObject({
      name: "Cancelled",
      status: "current",
    });
  });

  it("shows the current state alone without a workflow", () => {
    expect(stepsFor(undefined, detail("PLAT-31").state)).toHaveLength(1);
  });
});

describe("property edits", () => {
  it("sends nothing when the value is unchanged", () => {
    const issue = detail("PLAT-31");

    expect(changeFor("priority", String(issue.priority), issue)).toBeNull();
    expect(changeFor("priority", "3", issue)).toStrictEqual({ priority: 3 });
  });

  it("clears the parent when an issue becomes a tracker", () => {
    expect(changeFor("type", "tracker", detail("PLAT-31"))).toStrictEqual({
      type: "tracker",
      parentId: null,
    });
  });

  it("offers nothing to viewers and no state or parent on trackers", () => {
    expect(editableFields(detail("PLAT-31"), "notUsed", false).size).toBe(0);

    const tracker = editableFields(detail("PLAT-1"), "fibonacci", true);

    expect(tracker.has("state")).toBe(false);
    expect(tracker.has("parent")).toBe(false);
    expect(tracker.has("estimate")).toBe(false);
    expect(
      editableFields(detail("PLAT-31"), "fibonacci", true).has("estimate"),
    ).toBe(true);
  });
});

describe("choices", () => {
  const people = [
    { id: "h", displayName: "Hana", kind: "human" as const },
    { id: "a", displayName: "Atlas", kind: "agent" as const },
  ];

  it("offers only people as owners and marks agents as assignees", () => {
    const users = people.map((person) => ({ ...person, userId: person.id }));

    expect(
      ownerChoices(users as never, null).map((choice) => choice.name),
    ).toStrictEqual(["No owner", "Hana"]);
    expect(
      assigneeChoices(users as never, null).map((choice) => choice.name),
    ).toStrictEqual(["Unassigned", "Hana", "Atlas (agent)"]);
  });

  it("leaves the issue itself out of its possible parents", () => {
    const trackers = [
      { id: "1", identifier: "PLAT-1", title: "One" },
      { id: "2", identifier: "PLAT-2", title: "Two" },
    ];

    expect(
      parentChoices(trackers, "2", null).map((choice) => choice.id),
    ).toStrictEqual(["", "1"]);
  });
});

describe("activity lines", () => {
  const context = { issueType: "issue" as const, states: platform };

  it("names the state an issue moved to", () => {
    expect(
      describeEntry(
        {
          kind: "issue.changed",
          data: {
            fields: ["stateId", "priority"],
            stateId: platform.find((state) => state.name === "Done")?.id,
          },
        },
        context,
      ),
    ).toBe("moved this to Done and changed the priority");
  });

  it("names a logged decision by its key when known", () => {
    const entry = { kind: "decision.logged", data: { decisionId: "d1" } };

    expect(describeEntry(entry, context)).toBe("logged a decision");
    expect(
      describeEntry(entry, {
        ...context,
        decisionKeys: new Map([["d1", "D-00042-PLAT"]]),
      }),
    ).toBe("logged D-00042-PLAT");
  });

  it("says what happened to a document, by the API's document kinds", () => {
    const line = (kind: string) =>
      describeEntry(
        {
          kind,
          data: { documentId: "x1", reference: "PLAT-DOC-1", revision: 2 },
        },
        context,
      );

    expect(line("document.created")).toBe("added PLAT-DOC-1");
    expect(line("document.revised")).toBe("revised PLAT-DOC-1");
    expect(line("document.archived")).toBe("archived PLAT-DOC-1");
    expect(line("document.unarchived")).toBe("restored PLAT-DOC-1");
    expect(describeEntry({ kind: "document.created", data: {} }, context)).toBe(
      "added a document",
    );
  });

  it("names a linked decision whose status or text changed", () => {
    const keys = {
      ...context,
      decisionKeys: new Map([["d1", "D-00042-PLAT"]]),
    };

    const status = {
      kind: "decision.status-changed",
      data: { decisionId: "d1" },
    };

    const updated = { kind: "decision.updated", data: { decisionId: "d1" } };

    expect(describeEntry(status, keys)).toBe(
      "changed the status of D-00042-PLAT",
    );
    expect(describeEntry(status, context)).toBe(
      "changed the status of a decision",
    );
    expect(describeEntry(updated, keys)).toBe("updated D-00042-PLAT");
    expect(
      loggedDecisionIds([status, updated] as unknown as ActivityEntry[]),
    ).toStrictEqual(["d1"]);
  });

  it("words an unknown kind without its dots", () => {
    expect(describeEntry({ kind: "widget.re-tuned", data: {} }, context)).toBe(
      "widget re tuned",
    );
  });

  it("leaves comment events out and sorts oldest first", () => {
    const actor = {
      type: "integration" as const,
      person: null,
      userId: null,
      label: "",
    };

    const entries = [
      {
        id: "2",
        kind: "issue.archived",
        occurredAt: "2026-12-02",
        displayAt: "",
        data: {},
        actor,
        comment: null,
      },
      {
        id: "1",
        kind: "issue.created",
        occurredAt: "2026-12-01",
        displayAt: "",
        data: {},
        actor,
        comment: null,
      },
      {
        id: "3",
        kind: "comment.created",
        occurredAt: "2026-12-03",
        displayAt: "",
        data: {},
        actor,
        comment: null,
      },
    ] as unknown as ActivityEntry[];

    expect(
      describeActivity(entries, context).map(
        (line) => `${line.actorName} ${line.text}`,
      ),
    ).toStrictEqual(["Subspace created this issue", "Subspace archived this"]);
  });

  it("names a rescaled estimate and a deleted milestone", () => {
    expect(
      describeEntry(
        { kind: "issue.changed", data: { fields: ["estimate"], estimate: 5 } },
        context,
      ),
    ).toBe("estimated this at 5");
    expect(
      describeEntry(
        { kind: "issue.changed", data: { fields: ["estimate"] } },
        context,
      ),
    ).toBe("changed the estimate");
    expect(
      describeEntry(
        {
          kind: "issue.changed",
          data: { fields: ["milestoneId"], previousMilestoneId: "m1" },
        },
        context,
      ),
    ).toBe("removed the milestone");
  });

  it("tells resolving a thread from reopening it", () => {
    const actor = {
      type: "integration" as const,
      person: null,
      userId: null,
      label: "",
    };

    const resolution = (id: string, occurredAt: string) => ({
      id,
      kind: "comment.resolved",
      occurredAt,
      displayAt: "",
      data: { commentId: "c1" },
      actor,
      comment: { id: "c1", resolved: true },
    });

    const entries = [
      resolution("3", "2026-12-02"),
      resolution("1", "2026-12-01"),
      resolution("2", "2026-12-02"),
    ] as unknown as ActivityEntry[];

    for (const input of [entries, entries.toReversed()]) {
      expect(
        describeActivity(input, context).map(({ id, text }) => [id, text]),
      ).toStrictEqual([
        ["1", "resolved a thread"],
        ["2", "reopened a thread"],
        ["3", "resolved a thread"],
      ]);
    }

    expect(
      describeEntry({ kind: "comment.resolved", data: {} }, context),
    ).toBeNull();
  });

  it("joins clauses as a sentence", () => {
    expect(joinClauses(["a", "b", "c"])).toBe("a, b and c");
  });
});
