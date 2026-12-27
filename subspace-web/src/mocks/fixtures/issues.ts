/**
 * Sample issues: trees of trackers and sub-issues in PLAT, MOB and WEB, two
 * in the archived LEG, with agents as assignees and people as owners. Neutral
 * wording; keys use the API's format.
 */
import { sampleImages } from "./files.ts";
import { labels as sharedLabels } from "./labels.ts";
import { webIssueSeeds } from "./web/issues.ts";

import type { FixtureLabel } from "./labels.ts";
import type { people } from "./people.ts";
import type { components } from "@/lib/api/generated/schema.d.ts";
import type { StateType } from "@/lib/format/statuses.ts";

export type PersonKey = keyof typeof people;

export type FixtureState = components["schemas"]["ProjectState"];

/** A workflow state's id; each project's default keeps the id its project fixture names. */
function stateId(project: number, position: number) {
  return `00000000-0000-4000-8000-0000000005${String(project)}${String(position)}`;
}

interface StateSeed {
  readonly key: string;
  readonly name: string;
  readonly type: StateType;
}

const platformStates: readonly StateSeed[] = [
  { key: "triage", name: "Triage", type: "triage" },
  { key: "backlog", name: "Backlog", type: "backlog" },
  { key: "todo", name: "Todo", type: "unstarted" },
  { key: "started", name: "In progress", type: "started" },
  { key: "review", name: "In review", type: "started" },
  { key: "done", name: "Done", type: "completed" },
  { key: "cancelled", name: "Cancelled", type: "canceled" },
  { key: "duplicate", name: "Duplicate", type: "duplicate" },
];

const mobileStates: readonly StateSeed[] = platformStates.filter(
  (state) => state.key !== "review",
);

export interface FixtureProjectRef {
  readonly key: string;
  readonly id: string;
  /** The default state's id: the project fixture's `defaultStateId`. */
  readonly defaultStateId: string;
}

export const issueProjects: readonly FixtureProjectRef[] = [
  {
    key: "PLAT",
    id: "00000000-0000-4000-8000-000000000201",
    defaultStateId: "00000000-0000-4000-8000-000000000301",
  },
  {
    key: "MOB",
    id: "00000000-0000-4000-8000-000000000202",
    defaultStateId: "00000000-0000-4000-8000-000000000302",
  },
  {
    key: "LEG",
    id: "00000000-0000-4000-8000-000000000203",
    defaultStateId: "00000000-0000-4000-8000-000000000303",
  },
  {
    key: "WEB",
    id: "00000000-0000-4000-8000-000000000204",
    defaultStateId: "00000000-0000-4000-8000-000000000304",
  },
];

function workflow(
  project: FixtureProjectRef,
  number: number,
  seeds: readonly StateSeed[],
): FixtureState[] {
  return seeds.map((seed, position) => ({
    id:
      seed.key === "backlog"
        ? project.defaultStateId
        : stateId(number, position + 1),
    projectId: project.id,
    name: seed.name,
    type: seed.type,
    position: seeds.slice(0, position).filter((item) => item.type === seed.type)
      .length,
    isDefault: seed.key === "backlog",
  }));
}

const [platform, mobile, legacy, portal] = issueProjects;

/** An issue's id from its key's parts, so every area's fixtures agree on it. */
export function issueIdFor(key: string, number: number) {
  const digit = issueProjects.findIndex((project) => project.key === key) + 1;

  return `00000000-0000-4000-8000-00000001${String(digit)}${String(number).padStart(3, "0")}`;
}

/** An issue's id from its key, such as `PLAT-12`. */
export function issueIdOf(key: string) {
  const [projectKey = "", number = "0"] = key.split("-");

  return issueIdFor(projectKey, Number(number));
}

/** Each project's workflow, by project key. */
export const workflows: Readonly<Record<string, readonly FixtureState[]>> = {
  PLAT: platform ? workflow(platform, 1, platformStates) : [],
  MOB: mobile ? workflow(mobile, 2, mobileStates) : [],
  LEG: legacy ? workflow(legacy, 3, mobileStates) : [],
  WEB: portal ? workflow(portal, 4, platformStates) : [],
};

/** The label catalogue: the shared labels and a few more. */
export const issueLabels = {
  ...sharedLabels,
  api: {
    id: "00000000-0000-4000-8000-000000000311",
    name: "api",
    color: "#1f6feb",
    state: "active",
  },
  web: {
    id: "00000000-0000-4000-8000-000000000312",
    name: "web",
    color: "#8250df",
    state: "active",
  },
  security: {
    id: "00000000-0000-4000-8000-000000000313",
    name: "security",
    color: "#bf8700",
    state: "active",
  },
  chore: {
    id: "00000000-0000-4000-8000-000000000314",
    name: "chore",
    color: "#6e7781",
    state: "active",
  },
  legacy: {
    id: "00000000-0000-4000-8000-000000000315",
    name: "legacy",
    color: "#57606a",
    state: "archived",
  },
} as const satisfies Record<string, FixtureLabel>;

export type LabelKey = keyof typeof issueLabels;

/** One issue as the fixtures describe it; the mock store builds the API shapes. */
export interface IssueSeed {
  readonly key: string;
  readonly type?: "issue" | "tracker";
  readonly title: string;
  readonly summary?: string;
  readonly description?: string;
  /** A state key from the project's workflow seeds ("started", "review"…). */
  readonly state: string;
  readonly priority?: number;
  readonly owner?: PersonKey | null;
  readonly assignee?: PersonKey | null;
  readonly createdBy?: PersonKey;
  readonly labels?: readonly LabelKey[];
  readonly parent?: string;
  readonly due?: string;
  readonly estimate?: number;
  /** A cycle's number in the project's cycles (`cycles.ts`). */
  readonly cycle?: number;
  /** A milestone's name in the project's milestones (`milestones.ts`). */
  readonly milestone?: string;
  readonly ready?: boolean;
  readonly created: string;
  readonly updated: string;
  readonly archived?: { readonly at: string; readonly by: PersonKey };
  /** Who follows it, besides nobody by default. */
  readonly followers?: readonly PersonKey[];
}

export const issueSeeds: readonly IssueSeed[] = [
  {
    key: "PLAT-1",
    type: "tracker",
    title: "Live updates for the web app",
    summary: "Pages refresh on their own when issues change.",
    state: "started",
    priority: 2,
    owner: "ada",
    assignee: "perseus",
    labels: ["api", "web"],
    milestone: "M2 Sessions end to end",
    created: "2026-11-03T09:00:00Z",
    updated: "2026-12-03T15:20:00Z",
    followers: ["ada", "rui"],
  },
  {
    key: "PLAT-2",
    title: "Publish issue changes on the update stream",
    state: "done",
    priority: 2,
    owner: "ada",
    assignee: "perseus",
    labels: ["api"],
    parent: "PLAT-1",
    created: "2026-11-03T09:30:00Z",
    updated: "2026-11-21T11:00:00Z",
  },
  {
    key: "PLAT-3",
    title: "Reconnect the stream with back-off after a drop",
    state: "review",
    priority: 3,
    owner: "ada",
    assignee: "lynx",
    labels: ["web"],
    parent: "PLAT-1",
    created: "2026-11-04T10:00:00Z",
    updated: "2026-12-02T16:45:00Z",
  },
  {
    key: "PLAT-4",
    title: "Refresh open lists when a watched project changes",
    description:
      "When a live hint names a project a page watches, its lists read **their rows** again and keep what is on screen. See the [live updates](https://example.com/live) note.",
    state: "started",
    priority: 2,
    owner: "rui",
    assignee: "ada",
    labels: ["web", "design"],
    parent: "PLAT-1",
    due: "2026-12-11",
    created: "2026-11-05T09:10:00Z",
    updated: "2026-12-03T10:05:00Z",
    followers: ["ada"],
  },
  {
    key: "PLAT-5",
    title: "Show the live status in the rail",
    state: "todo",
    priority: 4,
    owner: "ada",
    assignee: null,
    labels: ["web", "design"],
    parent: "PLAT-1",
    created: "2026-11-06T09:00:00Z",
    updated: "2026-11-30T09:00:00Z",
  },
  {
    key: "PLAT-6",
    title: "Drop stale hints after an access change",
    state: "backlog",
    priority: 0,
    owner: "ada",
    assignee: null,
    parent: "PLAT-1",
    created: "2026-11-06T09:30:00Z",
    updated: "2026-11-06T09:30:00Z",
  },
  {
    key: "PLAT-7",
    type: "tracker",
    title: "Issue tracker API, version 1",
    summary: "The endpoints the web app and agents build on.",
    state: "started",
    priority: 1,
    owner: "rui",
    assignee: "ada",
    labels: ["api"],
    milestone: "M4 Go-live",
    created: "2026-10-12T09:00:00Z",
    updated: "2026-12-01T12:00:00Z",
    followers: ["rui", "noor"],
  },
  {
    key: "PLAT-8",
    title: "Page every list with an opaque cursor",
    state: "done",
    priority: 3,
    owner: "rui",
    assignee: "lynx",
    labels: ["api"],
    parent: "PLAT-7",
    created: "2026-10-13T09:00:00Z",
    updated: "2026-11-10T14:00:00Z",
  },
  {
    key: "PLAT-9",
    title: "Answer version conflicts with the current version",
    state: "started",
    priority: 2,
    owner: "rui",
    assignee: "rui",
    labels: ["api", "bug"],
    parent: "PLAT-7",
    estimate: 3,
    created: "2026-10-14T09:00:00Z",
    updated: "2026-12-02T09:40:00Z",
  },
  {
    key: "PLAT-10",
    title: "Problem documents for every refusal",
    state: "todo",
    priority: 3,
    owner: "rui",
    assignee: "perseus",
    labels: ["api", "docs"],
    parent: "PLAT-7",
    created: "2026-10-15T09:00:00Z",
    updated: "2026-11-25T09:00:00Z",
  },
  {
    key: "PLAT-12",
    title: "Issue short-lived API tokens to agents",
    summary: "Agents' tokens expire, so a leaked one stops working.",
    state: "todo",
    priority: 2,
    owner: "rui",
    assignee: "rui",
    labels: ["design"],
    created: "2026-11-12T09:00:00Z",
    updated: "2026-11-29T17:00:00Z",
    followers: ["ada"],
  },
  {
    key: "PLAT-14",
    title: "Rate limit the comment endpoint",
    state: "triage",
    priority: 0,
    owner: null,
    assignee: null,
    createdBy: "rui",
    labels: ["security"],
    created: "2026-12-02T08:00:00Z",
    updated: "2026-12-02T08:00:00Z",
    followers: ["noor"],
  },
  {
    key: "PLAT-15",
    title: "Keep a second copy of the update stream",
    state: "cancelled",
    priority: 4,
    owner: "ada",
    assignee: null,
    created: "2026-11-01T09:00:00Z",
    updated: "2026-11-18T09:00:00Z",
  },
  {
    key: "PLAT-16",
    title: "Refresh lists on project changes",
    state: "duplicate",
    priority: 3,
    owner: "ada",
    assignee: null,
    created: "2026-11-07T09:00:00Z",
    updated: "2026-11-08T09:00:00Z",
  },
  {
    key: "PLAT-20",
    type: "tracker",
    title: "Search across issues and decisions",
    state: "backlog",
    priority: 3,
    owner: "ada",
    assignee: null,
    labels: ["api", "web"],
    created: "2026-11-15T09:00:00Z",
    updated: "2026-11-20T09:00:00Z",
    followers: ["noor"],
  },
  {
    key: "PLAT-21",
    title: "Index issue titles and summaries",
    state: "backlog",
    priority: 3,
    owner: "ada",
    assignee: "perseus",
    labels: ["api"],
    parent: "PLAT-20",
    ready: true,
    created: "2026-11-15T09:30:00Z",
    updated: "2026-11-20T09:30:00Z",
  },
  {
    key: "PLAT-22",
    title: "Search box with recent queries",
    state: "backlog",
    priority: 4,
    owner: "rui",
    assignee: null,
    labels: ["web", "design"],
    parent: "PLAT-20",
    created: "2026-11-15T10:00:00Z",
    updated: "2026-11-20T10:00:00Z",
    followers: ["noor"],
  },
  {
    key: "PLAT-17",
    title: "Show token expiry in the account menu",
    state: "todo",
    priority: 3,
    owner: "rui",
    assignee: "lynx",
    labels: ["web"],
    created: "2026-11-20T09:00:00Z",
    updated: "2026-12-02T09:00:00Z",
  },
  {
    key: "PLAT-23",
    title: "Store audit events in their own table",
    state: "done",
    priority: 2,
    owner: "ada",
    assignee: "perseus",
    labels: ["api"],
    parent: "PLAT-7",
    created: "2026-11-24T09:00:00Z",
    updated: "2026-11-30T16:00:00Z",
  },
  {
    key: "PLAT-24",
    title: "Write the rate-limit guide",
    state: "todo",
    priority: 3,
    owner: "ada",
    assignee: "perseus",
    labels: ["docs"],
    created: "2026-11-25T09:00:00Z",
    updated: "2026-11-29T09:00:00Z",
  },
  {
    key: "PLAT-25",
    title: "Export audit events as CSV",
    state: "todo",
    priority: 3,
    owner: "rui",
    assignee: "perseus",
    labels: ["api"],
    parent: "PLAT-7",
    created: "2026-11-26T09:00:00Z",
    updated: "2026-11-30T09:00:00Z",
  },
  {
    key: "PLAT-31",
    title: "Stream issue changes to the web app over server-sent events",
    summary:
      "Pages poll today; send changes as they happen so open pages stay current.",
    description: [
      "Adds a server-sent events endpoint beside the API for issue changes.",
      "",
      "- Sends one hint per changed issue, with its key and version.",
      "- Keeps the connection alive with a comment every 15 seconds.",
      "- Closes after three minutes; the client opens it again.",
      "",
      "The stream reads tokens as PLAT-12 issues them; see D-00042-PLAT and the design PLAT-DOC-4.",
      "",
      ...sampleImages("PLAT"),
    ].join("\n"),
    state: "started",
    priority: 1,
    owner: "ada",
    assignee: "perseus",
    labels: ["api", "security", "web"],
    parent: "PLAT-1",
    due: "2026-12-12",
    milestone: "M2 Sessions end to end",
    created: "2026-11-23T09:00:00Z",
    updated: "2026-12-03T17:30:00Z",
    followers: ["ada", "rui"],
  },
  {
    key: "PLAT-40",
    title: "Write the upgrade notes for version 1",
    state: "todo",
    priority: 3,
    owner: "ada",
    assignee: "rui",
    labels: ["docs"],
    created: "2026-11-26T09:00:00Z",
    updated: "2026-11-28T09:00:00Z",
  },
  {
    key: "PLAT-41",
    title: "Prototype a long-polling fallback",
    state: "cancelled",
    priority: 4,
    owner: "ada",
    assignee: null,
    created: "2026-10-20T09:00:00Z",
    updated: "2026-11-02T09:00:00Z",
    archived: { at: "2026-11-02T09:00:00Z", by: "ada" },
  },
  {
    key: "MOB-1",
    type: "tracker",
    title: "Offline mode",
    summary: "The app keeps working on a train.",
    state: "started",
    priority: 2,
    owner: "rui",
    assignee: "lynx",
    labels: ["web"],
    milestone: "Field trial",
    created: "2026-11-02T09:00:00Z",
    updated: "2026-12-02T11:00:00Z",
    followers: ["ada"],
  },
  {
    key: "MOB-2",
    title: "Cache the last lists for reading offline",
    state: "done",
    priority: 2,
    owner: "rui",
    assignee: "lynx",
    parent: "MOB-1",
    created: "2026-11-02T09:30:00Z",
    updated: "2026-11-19T09:00:00Z",
  },
  {
    key: "MOB-3",
    title: "Queue comments written offline",
    state: "started",
    priority: 1,
    owner: "rui",
    assignee: "ada",
    labels: ["web", "bug"],
    parent: "MOB-1",
    due: "2026-12-09",
    created: "2026-11-03T09:00:00Z",
    updated: "2026-12-03T09:15:00Z",
  },
  {
    key: "MOB-4",
    title: "Sync queued changes when back online",
    state: "todo",
    priority: 2,
    owner: "rui",
    assignee: "lynx",
    parent: "MOB-1",
    created: "2026-11-03T09:30:00Z",
    updated: "2026-11-27T09:00:00Z",
  },
  {
    key: "MOB-5",
    title: "Tell people what is waiting to sync",
    state: "backlog",
    priority: 4,
    owner: "ada",
    assignee: null,
    labels: ["design"],
    parent: "MOB-1",
    created: "2026-11-04T09:00:00Z",
    updated: "2026-11-04T09:00:00Z",
  },
  {
    key: "MOB-7",
    title: "Sign in with the platform's tokens",
    state: "done",
    priority: 2,
    owner: "rui",
    assignee: "lynx",
    labels: ["security"],
    created: "2026-11-20T09:00:00Z",
    updated: "2026-11-23T09:00:00Z",
  },
  {
    key: "MOB-9",
    title: "Offline banner when the live stream drops",
    state: "backlog",
    priority: 0,
    owner: "ada",
    assignee: "perseus",
    labels: ["web"],
    ready: true,
    created: "2026-11-24T09:00:00Z",
    updated: "2026-11-24T09:00:00Z",
  },
  {
    key: "MOB-11",
    title: "Preview spreadsheets in the file viewer",
    state: "todo",
    priority: 3,
    owner: "ada",
    assignee: "lynx",
    labels: ["web", "design", "chore"],
    created: "2026-11-25T09:00:00Z",
    updated: "2026-11-30T09:00:00Z",
  },
  {
    key: "MOB-12",
    title: "Sign in with a passkey",
    state: "done",
    priority: 2,
    owner: "rui",
    assignee: "rui",
    labels: ["security"],
    created: "2026-10-30T09:00:00Z",
    updated: "2026-11-14T09:00:00Z",
    followers: ["ada"],
  },
  {
    key: "MOB-13",
    type: "tracker",
    title: "Complete the offline storage prototype",
    state: "done",
    created: "2026-11-02T09:00:00Z",
    updated: "2026-11-30T09:00:00Z",
  },
  {
    key: "LEG-1",
    title: "Import the old ticket archive",
    state: "done",
    priority: 3,
    owner: "ada",
    assignee: "rui",
    labels: ["legacy"],
    created: "2026-09-01T09:00:00Z",
    updated: "2026-11-15T09:00:00Z",
  },
  {
    key: "LEG-2",
    title: "Map old states to the new workflow",
    state: "backlog",
    priority: 4,
    owner: "ada",
    assignee: null,
    created: "2026-09-02T09:00:00Z",
    updated: "2026-11-15T09:00:00Z",
  },
  ...webIssueSeeds,
];
