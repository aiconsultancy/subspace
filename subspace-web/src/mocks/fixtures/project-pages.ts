/**
 * Issues the project pages read: each project's trackers, its issue counts
 * by state type, and the issues that documents belong to. The issues area
 * keeps the full issue fixtures; these are only what the project and
 * document pages need.
 */
import { projects } from "./projects.ts";
import { people } from "./people.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";
import type { FixturePerson } from "./people.ts";

type IssueFields = components["schemas"]["IssueFields"];

type IssueDetail = components["schemas"]["IssueDetail"];

type Person = components["schemas"]["Person"];

type StateType = IssueFields["state"]["type"];

/** A fixture person as the API's `Person`. */
export function personOf(person: FixturePerson): Person {
  return {
    userId: person.id,
    displayName: person.displayName,
    username: person.username,
    isFormerMember: false,
    kind: person.kind,
    agent:
      person.kind === "agent"
        ? {
            rank: "captain",
            fleet: "Example fleet",
            ship: null,
            fleetId: null,
            shipId: null,
          }
        : null,
  };
}

const stateNames: Readonly<Record<StateType, string>> = {
  triage: "Triage",
  backlog: "Backlog",
  unstarted: "Todo",
  started: "In progress",
  completed: "Done",
  canceled: "Cancelled",
  duplicate: "Duplicate",
};

function projectId(key: string) {
  return projects.find((project) => project.key === key)?.id ?? "";
}

interface IssueSeed {
  readonly sequence: number;
  readonly key: string;
  readonly number: number;
  readonly title: string;
  readonly state: StateType;
  readonly type?: IssueFields["type"];
  readonly progress?: readonly [done: number, total: number];
}

function issue(seed: IssueSeed): IssueFields {
  const stateSequence = Object.keys(stateNames).indexOf(seed.state) + 1;
  const [done, total] = seed.progress ?? [0, 0];

  return {
    id: `00000000-0000-4000-8000-0000000005${String(seed.sequence).padStart(2, "0")}`,
    identifier: `${seed.key}-${seed.number}`,
    projectId: projectId(seed.key),
    projectKey: seed.key,
    type: seed.type ?? "issue",
    title: seed.title,
    summary: null,
    state: {
      id: `00000000-0000-4000-8000-0000000006${String(stateSequence).padStart(2, "0")}`,
      type: seed.state,
      name: stateNames[seed.state],
    },
    assignee: personOf(people.lyra),
    readyForAgents: false,
    owner: personOf(people.ada),
    priority: 2,
    estimate: null,
    dueDate: null,
    labels: [],
    milestoneId: null,
    parentId: null,
    blocked: false,
    archivedAt: null,
    createdAt: "2026-10-05T09:00:00Z",
    updatedAt: "2026-12-02T09:14:00Z",
    version: 3,
    progress:
      seed.progress === undefined
        ? null
        : {
            total,
            done,
            canceled: 0,
            duplicate: 0,
            sample: [],
            hasMore: false,
          },
    commentCount: 0,
    todoCounts: { total: 0, done: 0 },
    lastActivityAt: "2026-12-02T09:14:00Z",
    lastActivity: null,
    relayedCrew: null,
    provenance: null,
    cycle: null,
    cycleId: null,
    pullRequestSummary: null,
  };
}

/** Trackers, in the order the API lists them. */
export const trackers: readonly IssueFields[] = [
  issue({
    sequence: 1,
    key: "PLAT",
    number: 1,
    type: "tracker",
    title: "Platform API: authentication and sessions",
    state: "started",
    progress: [3, 5],
  }),
  issue({
    sequence: 2,
    key: "PLAT",
    number: 2,
    type: "tracker",
    title: "Platform API: billing exports",
    state: "backlog",
    progress: [0, 2],
  }),
  issue({
    sequence: 3,
    key: "PLAT",
    number: 3,
    type: "tracker",
    title: "Observability and alerts",
    state: "unstarted",
  }),
  issue({
    sequence: 4,
    key: "MOB",
    number: 1,
    type: "tracker",
    title: "Mobile app: offline mode",
    state: "started",
    progress: [1, 4],
  }),
];

/** Issues that documents belong to. */
export const documentIssues: readonly IssueDetail[] = [
  issue({
    sequence: 12,
    key: "PLAT",
    number: 12,
    title: "Store sessions in the database",
    state: "started",
  }),
  issue({
    sequence: 13,
    key: "MOB",
    number: 3,
    title: "Sync drafts when the phone is back online",
    state: "backlog",
  }),
].map((fields) => ({
  ...fields,
  description: null,
  mentions: [],
  todos: [],
  createdBy: personOf(people.ada),
  startedAt: null,
  completedAt: null,
  canceledAt: null,
  archivedBy: null,
  parent: null,
  duplicateOf: null,
  children: null,
  relations: null,
}));

/** Issue counts by state type, per project. */
export const issueCounts: Readonly<
  Record<string, Readonly<Partial<Record<StateType, number>>>>
> = {
  PLAT: { backlog: 5, unstarted: 2, started: 3, completed: 4, canceled: 1 },
  MOB: { unstarted: 2, started: 2, completed: 1, duplicate: 1 },
  LEG: { completed: 6 },
};
