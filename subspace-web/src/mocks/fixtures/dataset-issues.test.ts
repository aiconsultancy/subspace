import { describe, expect, it } from "vitest";

import {
  distinct,
  issuesIn,
  linkedPullRequests,
  projectRecords,
  trackerStates,
  unlinkedEvidence,
} from "@/test/dataset.ts";

import { commentSeeds, todoSeeds } from "./issues-conversation.ts";
import { issueEvidenceFixtures } from "./issues-evidence.ts";
import { relationSeeds } from "./issues-relations.ts";
import { issueIdOf, issueSeeds } from "./issues.ts";
import { people } from "./people.ts";

const web = issueSeeds.filter(({ key }) => key.startsWith("WEB-"));

const trackers = issueSeeds.filter(
  ({ type, archived }) => type === "tracker" && archived === undefined,
);

/** The Customer portal's board shows everything an issue can have. */
describe("the sample issues", () => {
  it("are in every state and at every priority", () => {
    expect(distinct(web.map(({ state }) => state))).toStrictEqual([
      "backlog",
      "cancelled",
      "done",
      "duplicate",
      "review",
      "started",
      "todo",
      "triage",
    ]);
    expect(
      distinct(web.map(({ priority = 0 }) => String(priority))),
    ).toStrictEqual(["0", "1", "2", "3", "4"]);
  });

  it.each([
    "assignee",
    "cycle",
    "due",
    "estimate",
    "labels",
    "milestone",
    "parent",
    "type",
  ] as const)("use %s", (field) => {
    expect(web.filter((seed) => seed[field]).length).toBeGreaterThan(1);
  });

  it("have relations, and a cycle before and after the current one", () => {
    expect(
      relationSeeds.filter(({ from }) => from.startsWith("WEB-")).length,
    ).toBeGreaterThan(2);
    expect(
      distinct(projectRecords("WEB").cycles.map(({ state }) => state)),
    ).toStrictEqual(["closed", "current", "upcoming"]);
  });

  it("have comments by people and agents, replies and to-dos on the main one", () => {
    const comments = commentSeeds.filter(({ issue }) => issue === "WEB-3");
    const todos = todoSeeds.filter(({ issue }) => issue === "WEB-3");

    expect(
      distinct(comments.map(({ author }) => people[author].kind)),
    ).toStrictEqual(["agent", "human"]);
    expect(comments.some(({ parent }) => parent !== undefined)).toBe(true);
    expect(distinct(todos.map(({ done }) => String(done)))).toStrictEqual([
      "false",
      "true",
    ]);
  });

  it.each(trackers)(
    "give the tracker $key a state that its sub-issues give it",
    ({ key, state }) => {
      expect(trackerStates(key)).toContain(state);
    },
  );

  it("hold the production failures that Stargate filed, none of them on Billing", () => {
    const failures = web.filter(({ parent }) => parent === "WEB-25");

    expect(
      failures.map(({ title, state, assignee, createdBy }) => ({
        title,
        state,
        assignee,
        createdBy,
      })),
    ).toStrictEqual([
      {
        title: "[production] portal: PORTAL-42",
        state: "todo",
        assignee: "perseus",
        createdBy: "rowan",
      },
      {
        title: "[production] portal: HTTP-5xx",
        state: "triage",
        assignee: null,
        createdBy: "rowan",
      },
    ]);
    expect(
      failures.filter(({ summary = "", description = "" }) =>
        /billing/iu.test(summary + description),
      ),
    ).toStrictEqual([]);
  });

  it("have pull requests in each state", () => {
    expect(
      distinct(linkedPullRequests.map(({ state }) => state)),
    ).toStrictEqual(["closed", "merged", "open"]);
    expect(linkedPullRequests.some(({ isDraft }) => isDraft)).toBe(true);
  });
});

describe("the sample evidence", () => {
  it("is by people and agents, with pictures and a note that says what was checked", () => {
    expect(
      distinct(issueEvidenceFixtures.map(({ createdBy }) => createdBy?.kind)),
    ).toStrictEqual(["agent", "human"]);
    expect(
      issueEvidenceFixtures.filter(({ media }) => media.length > 1).length,
    ).toBeGreaterThan(2);
    expect(
      issueEvidenceFixtures.filter(({ note }) => String(note).length < 80),
    ).toStrictEqual([]);
  });

  it("shows WEB-2 with an agent's pictures and what a person saw", () => {
    const shown = issueEvidenceFixtures.filter(
      ({ issueId }) => issueId === issueIdOf("WEB-2"),
    );

    expect(
      shown.map(({ createdBy, media }) => [
        createdBy?.displayName,
        createdBy?.kind,
        media.length,
      ]),
    ).toStrictEqual([
      ["Lynx", "agent", 3],
      ["Jane Adeyemi", "human", 0],
    ]);
  });

  it("names pull requests that its issue links", () => {
    expect(unlinkedEvidence()).toStrictEqual([]);
  });

  it.each([
    ["PLAT", "PLAT-8"],
    ["MOB", "MOB-7"],
    ["WEB", "WEB-13"],
  ])(
    "covers the finished work of %s but %s, for the link to what has none",
    (project, key) => {
      const finished = issuesIn(project, "done");

      expect(finished.length).toBeGreaterThan(1);
      expect(finished.filter(({ evidence }) => !evidence)).toStrictEqual([
        { key, evidence: false },
      ]);
    },
  );

  it("covers the Customer portal's work in review", () => {
    expect(
      issuesIn("WEB", "review").map(({ evidence }) => evidence),
    ).toStrictEqual([true, true]);
  });
});
