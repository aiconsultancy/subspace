import type { Member } from "../../identity";
import { markdownMentions } from "../../mentions";
import type {
  issueActivity,
  issueWorkedBy,
  labels,
  pullRequestLinks,
  pullRequests,
  stateTypes,
} from "../../schema";

export type SnapshotLabel = typeof labels.$inferSelect;
export type SnapshotActivity = typeof issueActivity.$inferSelect;
export type SnapshotStateType = (typeof stateTypes)[number];

/** The issue fields a snapshot reads. Either backend's issue row satisfies it. */
export type SnapshotIssue = {
  readonly id: string;
  readonly projectId: string;
  readonly parentId: string | null;
  readonly assigneeId: string | null;
  readonly ownerId: string | null;
  readonly createdById: string;
  readonly archivedById: string | null;
  readonly description: string | null;
};

export type SnapshotRow = { readonly issue: SnapshotIssue };

export type SnapshotDetail = SnapshotRow & { readonly labelIds?: readonly string[] };

export type SnapshotPull = {
  readonly issueId: string;
  readonly kind: (typeof pullRequestLinks.$inferSelect)["kind"];
  readonly state: (typeof pullRequests.$inferSelect)["state"];
  readonly seen: Date;
};

export type SnapshotProgressSample = { readonly id: string; readonly stateType: SnapshotStateType };

export type SnapshotProgress = {
  readonly issueId: string;
  readonly total: number;
  readonly done: number;
  readonly canceled: number;
  readonly duplicate: number;
  readonly sample: readonly SnapshotProgressSample[];
  readonly hasMore: boolean;
};

/** The per-issue facts a backend reads for a snapshot, before people and DTO mapping. */
export type IssueSnapshotFacts = {
  readonly workers: readonly (typeof issueWorkedBy.$inferSelect)[];
  readonly labels: readonly { readonly issueId: string; readonly label: SnapshotLabel }[];
  readonly comments: readonly { readonly issueId: string; readonly count: number }[];
  readonly todos: readonly {
    readonly issueId: string;
    readonly total: number;
    readonly done: number;
  }[];
  readonly heads: readonly SnapshotActivity[];
  readonly blocked: readonly string[];
  readonly pulls: readonly SnapshotPull[];
  readonly visibleParents: readonly string[];
};

export const emptySnapshotFacts: IssueSnapshotFacts = {
  workers: [],
  labels: [],
  comments: [],
  todos: [],
  heads: [],
  blocked: [],
  pulls: [],
  visibleParents: [],
};

/**
 * One row of the statement that counts what each issue has. A `parent` row holds its own ID, and
 * the totals of a `blocker` or `parent` row mean nothing.
 */
export type SnapshotCount = {
  readonly issueId: string;
  readonly fact: "comment" | "todo" | "blocker" | "parent";
  readonly total: number;
  readonly done: number;
};

/** `parents` are those of an unrestricted reader, who can see them all. */
export function countedFacts(rows: readonly SnapshotCount[], parents?: readonly string[]) {
  const of = (fact: SnapshotCount["fact"]) => rows.filter((row) => row.fact === fact);
  return {
    comments: of("comment").map(({ issueId, total }) => ({ issueId, count: total })),
    todos: of("todo"),
    blocked: of("blocker").map(({ issueId }) => issueId),
    visibleParents: parents ?? of("parent").map(({ issueId }) => issueId),
  };
}

export const maxProgressSamples = 40;

export function snapshotIssueIds(rows: readonly SnapshotRow[]) {
  return [...new Set(rows.map(({ issue }) => issue.id))];
}

export function snapshotParentIds(rows: readonly SnapshotRow[], detail?: SnapshotRow) {
  const parents = new Set(rows.flatMap(({ issue }) => (issue.parentId ? [issue.parentId] : [])));
  if (detail?.issue.parentId) parents.add(detail.issue.parentId);
  return [...parents];
}

/**
 * The people the rows name include current and former assignees, owners, latest actors, the creator,
 * archiver and mentions. Both backends gather them here before reading their member placement.
 */
export function snapshotPeopleIds(
  rows: readonly SnapshotRow[],
  heads: readonly SnapshotActivity[],
  detail?: SnapshotRow,
  workers: IssueSnapshotFacts["workers"] = [],
) {
  const people = new Set(workers.map(({ userId }) => userId));
  for (const { issue } of rows) {
    if (issue.assigneeId) people.add(issue.assigneeId);
    if (issue.ownerId) people.add(issue.ownerId);
  }
  for (const head of heads) if (head.actorId) people.add(head.actorId);
  if (detail) {
    if (detail.issue.assigneeId) people.add(detail.issue.assigneeId);
    if (detail.issue.ownerId) people.add(detail.issue.ownerId);
    people.add(detail.issue.createdById);
    if (detail.issue.archivedById) people.add(detail.issue.archivedById);
    for (const { userId } of markdownMentions(detail.issue.description)) people.add(userId);
  }
  return [...people];
}

export function assembleIssueSnapshot(
  facts: IssueSnapshotFacts,
  members: readonly Member[],
  progress: readonly SnapshotProgress[],
) {
  return {
    visibleParents: new Set(facts.visibleParents),
    membersById: new Map(members.map((user) => [user.id, user])),
    workersByIssue: Map.groupBy(facts.workers, ({ issueId }) => issueId),
    labelsByIssue: Map.groupBy(facts.labels, ({ issueId }) => issueId),
    commentsByIssue: new Map(facts.comments.map(({ issueId, count }) => [issueId, count])),
    headByIssue: new Map(facts.heads.map((event) => [event.issueId, event])),
    blocked: new Set(facts.blocked),
    pullSummary: Map.groupBy(facts.pulls, ({ issueId }) => issueId),
    todoCounts: new Map(facts.todos.map(({ issueId, total, done }) => [issueId, { total, done }])),
    progress: new Map(progress.map(({ issueId, ...entry }) => [issueId, entry])),
  };
}

export type IssueSnapshot = ReturnType<typeof assembleIssueSnapshot>;
