/**
 * The mock's issue records: built from the fixtures, changed by writes, and
 * read back in the API's shapes. `resetMockState` puts them back.
 */
import {
  activitySeeds,
  commentSeeds,
  todoSeeds,
} from "@/mocks/fixtures/issues-conversation.ts";
import { relationSeeds } from "@/mocks/fixtures/issues-relations.ts";
import {
  issueIdFor,
  issueLabels,
  issueSeeds,
} from "@/mocks/fixtures/issues.ts";
import { milestoneNamed } from "@/mocks/fixtures/milestones.ts";
import { everyone, people, personOf } from "@/mocks/fixtures/people.ts";
import { canEditProject, readableProjects } from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { projects, workflows } from "./project-store.ts";

import type { Comment } from "@/integrations/issues/types.ts";
import type { RelationSeed } from "@/mocks/fixtures/issues-relations.ts";
import type { StateType } from "@/lib/format/statuses.ts";

export interface IssueRecord {
  id: string;
  number: number;
  projectRank: number;
  subIssueRank: number;
  projectKey: string;
  type: "issue" | "tracker";
  title: string;
  summary: string | null;
  description: string | null;
  stateId: string;
  priority: number;
  ownerId: string | null;
  assigneeId: string | null;
  createdById: string | null;
  labelIds: string[];
  parentId: string | null;
  dueDate: string | null;
  estimate: number | null;
  milestoneId: string | null;
  cycleNumber: number | null;
  readyForAgents: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  canceledAt: string | null;
  archivedAt: string | null;
  archivedById: string | null;
  version: number;
  followerIds: Set<string>;
  /** People who chose to follow or stop following, which automatic follows respect. */
  followChoiceIds: Set<string>;
}

export interface CommentRecord {
  kind: Comment["kind"];
  needsAttention: boolean;
  id: string;
  issueId: string;
  parentCommentId: string | null;
  authorId: string;
  body: string;
  version: number;
  createdAt: string;
  editedAt: string | null;
  archivedAt: string | null;
  deletedAt: string | null;
  resolvedById: string | null;
  resolvedAt: string | null;
  mediaIds: readonly string[];
}

export interface TodoRecord {
  id: string;
  issueId: string;
  position: number;
  text: string;
  done: boolean;
  doneAt: string | null;
  createdById: string;
  doneById: string | null;
  updatedById: string | null;
  updatedAt: string;
  version: number;
}

export interface ActivityRecord {
  id: string;
  issueId: string;
  kind: string;
  actorId: string;
  at: string;
  data: Readonly<Record<string, unknown>>;
}

interface Store {
  issues: IssueRecord[];
  comments: CommentRecord[];
  todos: TodoRecord[];
  activity: ActivityRecord[];
  relations: RelationSeed[];
  sequence: number;
}

function splitKey(key: string) {
  const [projectKey = "", number = "0"] = key.split("-");

  return { projectKey, number: Number(number) };
}

function stateFor(projectKey: string, key: string) {
  const states = workflows[projectKey] ?? [];

  const names: Readonly<Record<string, string>> = {
    triage: "Triage",
    backlog: "Backlog",
    todo: "Todo",
    started: "In progress",
    review: "In review",
    done: "Done",
    cancelled: "Cancelled",
    duplicate: "Duplicate",
  };

  return states.find((state) => state.name === names[key]) ?? states[0];
}

/** When the seeded activity first moved an issue, or a tracker's sub-issue, to a started state. */
function startedAtFor(key: string) {
  const started = new Set(
    (workflows[splitKey(key).projectKey] ?? [])
      .filter(({ type }) => type === "started")
      .map(({ id }) => id),
  );

  const keys = new Set([
    key,
    ...issueSeeds
      .filter(({ parent }) => parent === key)
      .map((item) => item.key),
  ]);

  return activitySeeds
    .filter(({ issue, data }) => {
      const state = data?.["stateId"];

      return keys.has(issue) && typeof state === "string" && started.has(state);
    })
    .map(({ at }) => at)
    .toSorted()
    .at(0);
}

function datesFor(key: string, type: StateType | undefined, updated: string) {
  return {
    startedAt:
      type === "started" || type === "completed"
        ? (startedAtFor(key) ?? updated)
        : null,
    completedAt: type === "completed" ? updated : null,
    canceledAt: type === "canceled" || type === "duplicate" ? updated : null,
  };
}

function seedIssues(): IssueRecord[] {
  return issueSeeds.map((seed) => {
    const { projectKey, number } = splitKey(seed.key);
    const state = stateFor(projectKey, seed.state);
    const owner = seed.owner === undefined ? "ada" : seed.owner;
    const parent = seed.parent === undefined ? null : splitKey(seed.parent);

    return {
      id: issueIdFor(projectKey, number),
      number,
      projectRank: number,
      subIssueRank: number,
      projectKey,
      type: seed.type ?? "issue",
      title: seed.title,
      summary: seed.summary ?? null,
      description: seed.description ?? null,
      stateId: state?.id ?? "",
      priority: seed.priority ?? 0,
      ownerId: owner === null ? null : people[owner].id,
      assigneeId: seed.assignee ? people[seed.assignee].id : null,
      createdById: people[seed.createdBy ?? owner ?? "ada"].id,
      labelIds: (seed.labels ?? []).map((label) => issueLabels[label].id),
      parentId: parent ? issueIdFor(parent.projectKey, parent.number) : null,
      dueDate: seed.due ?? null,
      estimate: seed.estimate ?? null,
      milestoneId:
        seed.milestone === undefined
          ? null
          : (milestoneNamed(projectKey, seed.milestone)?.id ?? null),
      cycleNumber: seed.cycle ?? null,
      readyForAgents: seed.ready ?? false,
      createdAt: seed.created,
      updatedAt: seed.updated,
      ...datesFor(seed.key, state?.type, seed.updated),
      archivedAt: seed.archived?.at ?? null,
      archivedById: seed.archived ? people[seed.archived.by].id : null,
      version: 1,
      followerIds: new Set((seed.followers ?? []).map((key) => people[key].id)),
      followChoiceIds: new Set(),
    };
  });
}

function seedComments(): CommentRecord[] {
  return commentSeeds.map((seed) => {
    const { projectKey, number } = splitKey(seed.issue);

    return {
      id: seed.id,
      issueId: issueIdFor(projectKey, number),
      parentCommentId: seed.parent ?? null,
      authorId: people[seed.author].id,
      kind: seed.kind ?? "comment",
      needsAttention: seed.needsAttention ?? false,
      body: seed.deleted === true ? "" : seed.body,
      version: 1,
      createdAt: seed.at,
      editedAt: seed.editedAt ?? null,
      archivedAt: null,
      deletedAt: seed.deleted === true ? seed.at : null,
      resolvedById: seed.resolvedBy ? people[seed.resolvedBy].id : null,
      resolvedAt: seed.resolvedBy ? seed.at : null,
      mediaIds: seed.media ?? [],
    };
  });
}

function seedTodos(): TodoRecord[] {
  return todoSeeds.map((seed, position) => {
    const { projectKey, number } = splitKey(seed.issue);
    const doneAt = seed.done ? (seed.doneAt ?? "2026-11-29T15:40:00Z") : null;

    return {
      id: seed.id,
      issueId: issueIdFor(projectKey, number),
      position,
      text: seed.text,
      done: seed.done,
      doneAt,
      createdById: people[seed.by].id,
      doneById: seed.done ? people[seed.by].id : null,
      updatedById: null,
      updatedAt: doneAt ?? "2026-11-23T09:00:00Z",
      version: 1,
    };
  });
}

function fresh(): Store {
  return {
    issues: seedIssues(),
    comments: seedComments(),
    todos: seedTodos(),
    activity: [],
    relations: [...relationSeeds],
    sequence: 0,
  };
}

let store = fresh();

/** The records as written so far. */
export function issueStore() {
  return store;
}

/** Back to the fixtures; `resetMockState` calls it. */
export function resetIssueStore() {
  store = fresh();
}

onMockReset(resetIssueStore);

/** A new id for a record the mock creates. */
export function nextId() {
  store.sequence += 1;

  return `00000000-0000-4000-9000-${String(store.sequence).padStart(12, "0")}`;
}

export function keyOf(issue: IssueRecord) {
  return `${issue.projectKey}-${String(issue.number)}`;
}

export function projectOf(issue: Pick<IssueRecord, "projectKey">) {
  return projects.find((project) => project.key === issue.projectKey);
}

/** True when the persona may read the issue's project (archived ones too). */
export function canRead(issue: IssueRecord) {
  return readableProjects().some((project) => project.key === issue.projectKey);
}

/** True when the persona may change issues in the project. */
export function canEdit(projectKey: string) {
  const project = projects.find((item) => item.key === projectKey);

  return Boolean(project && !project.archived && canEditProject(project));
}

/** Finds a readable issue by key or id, ignoring case. */
export function findIssue(reference: string) {
  const wanted = reference.toUpperCase();

  return store.issues.find(
    (issue) =>
      canRead(issue) &&
      (keyOf(issue) === wanted || issue.id.toUpperCase() === wanted),
  );
}

/** Any issue by key, readable or not. */
export function issueByKey(key: string) {
  return store.issues.find((issue) => keyOf(issue) === key.toUpperCase());
}

export function issueById(id: string | null) {
  return id === null
    ? undefined
    : store.issues.find((issue) => issue.id === id);
}

export function personById(id: string | null) {
  const person = everyone.find((item) => item.id === id);

  return person ? personOf(person) : null;
}

export function stateOf(issue: Pick<IssueRecord, "projectKey" | "stateId">) {
  const states = workflows[issue.projectKey] ?? [];
  const state = states.find((item) => item.id === issue.stateId) ?? states[0];

  return {
    id: state?.id ?? issue.stateId,
    type: state?.type ?? "backlog",
    name: state?.name ?? "Backlog",
  };
}

export function labelsOf(issue: Pick<IssueRecord, "labelIds">) {
  return issue.labelIds.flatMap((id) => {
    const label = Object.values(issueLabels).find((item) => item.id === id);

    return label ? [{ ...label }] : [];
  });
}

/** Records an activity entry, newest last. */
export function recordActivity(
  issue: IssueRecord,
  kind: string,
  actorId: string,
  data: Readonly<Record<string, unknown>> = {},
) {
  store.activity.push({
    id: nextId(),
    issueId: issue.id,
    kind,
    actorId,
    at: new Date().toISOString(),
    data,
  });
}
