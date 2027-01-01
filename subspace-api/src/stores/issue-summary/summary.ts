import { memberKind, type Member } from "../../identity";
import { person } from "../../projects";
import type { cycles, issues, states } from "../../schema";
import { dateTime, dateTimeOrNull } from "../../validation";
import type { IssueSnapshot, SnapshotActivity, SnapshotPull } from "../issue-snapshot/contract";

type State = Pick<typeof states.$inferSelect, "id" | "name" | "type">;
export type SummaryRow = {
  issue: typeof issues.$inferSelect;
  project: { key: string };
  state: State;
  cycle: typeof cycles.$inferSelect | null;
};

export const activityDto = (event: SnapshotActivity, actor: Member | null | undefined) => ({
  id: event.id,
  kind: event.kind,
  occurredAt: dateTime(event.createdAt),
  actor: actor
    ? { type: memberKind(actor), userId: actor.id, person: person(actor)!, label: null }
    : { type: "integration" as const, userId: null, person: null, label: "GitHub" },
  data: event.data,
});

/** What the pull requests linked to an issue come to. */
export const pullRequestSummary = (pulls: readonly SnapshotPull[]) => ({
  total: pulls.length,
  open: pulls.filter(({ state }) => state === "open").length,
  closed: pulls.filter(({ state }) => state === "closed").length,
  merged: pulls.filter(({ state }) => state === "merged").length,
  closingPending: pulls.filter(({ state, kind }) => state === "open" && kind === "closes").length,
  lastObservedAt: dateTime(
    new Date(pulls.reduce((latest, { seen }) => Math.max(latest, seen.valueOf()), 0)),
  ),
});

function stateSummary(row: State) {
  return { id: row.id, name: row.name, type: row.type };
}

export function issueDto(row: SummaryRow, snapshot: IssueSnapshot) {
  const issue = row.issue;
  const parentId =
    issue.parentId && snapshot.visibleParents.has(issue.parentId) ? issue.parentId : null;
  const event = snapshot.headByIssue.get(issue.id);
  const pulls = snapshot.pullSummary.get(issue.id);
  const actor = event?.actorId ? snapshot.membersById.get(event.actorId) : undefined;
  return {
    id: issue.id,
    identifier: issue.identifier,
    projectId: issue.projectId,
    projectKey: row.project.key,
    type: issue.type,
    title: issue.title,
    summary: issue.summary,
    state: stateSummary(row.state),
    assignee: person(issue.assigneeId ? snapshot.membersById.get(issue.assigneeId) : null),
    readyForAgents: issue.readyForAgents,
    owner: person(issue.ownerId ? snapshot.membersById.get(issue.ownerId) : null),
    priority: issue.priority,
    estimate: issue.estimate,
    dueDate: issue.dueDate,
    labels: (snapshot.labelsByIssue.get(issue.id) ?? []).map(({ label }) => label),
    milestoneId: issue.milestoneId,
    parentId,
    projectRank: issue.projectRank,
    subIssueRank: parentId ? issue.subIssueRank : null,
    blocked: snapshot.blocked.has(issue.id),
    archivedAt: dateTimeOrNull(issue.archivedAt),
    createdAt: dateTime(issue.createdAt),
    updatedAt: dateTime(issue.updatedAt),
    version: issue.version,
    progress:
      snapshot.progress.get(issue.id) ??
      (issue.type === "tracker"
        ? { total: 0, done: 0, canceled: 0, duplicate: 0, sample: [], hasMore: false }
        : null),
    commentCount: snapshot.commentsByIssue.get(issue.id) ?? 0,
    todoCounts: snapshot.todoCounts.get(issue.id) ?? { total: 0, done: 0 },
    lastActivityAt: dateTime(issue.lastActivityAt),
    lastActivity: event ? activityDto(event, actor) : null,
    relayedCrew: issue.relayedCrew,
    provenance: issue.provenance,
    workedBy: (snapshot.workersByIssue.get(issue.id) ?? []).map(
      ({ userId, createdAt, reason }) => ({
        person: person(snapshot.membersById.get(userId))!,
        addedAt: dateTime(createdAt),
        reason,
      }),
    ),
    cycle: row.cycle,
    cycleId: issue.cycleId,
    pullRequestSummary: pulls ? { ...pullRequestSummary(pulls), checksState: null } : null,
  };
}

export function issueReference({ issue, state }: Pick<SummaryRow, "issue" | "state">) {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    summary: issue.summary,
    type: issue.type,
    state: stateSummary(state),
    archived: Boolean(issue.archivedAt),
  };
}

export function issueSummariesInOrder(
  ids: readonly string[],
  rows: readonly SummaryRow[],
  snapshot: IssueSnapshot,
) {
  const rowById = new Map(rows.map((row) => [row.issue.id, row]));
  return ids.flatMap((id) => {
    const row = rowById.get(id);
    return row ? [issueDto(row, snapshot)] : [];
  });
}
