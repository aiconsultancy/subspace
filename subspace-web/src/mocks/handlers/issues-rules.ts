/**
 * The rules the mock checks before an issue write, and the live hint it
 * sends after one. Field limits follow the API: a title of at most 200
 * characters and a summary of at most 300, both on one line.
 */
import { issueLabels } from "@/mocks/fixtures/issues.ts";
import { problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { emitLive } from "@/mocks/state.ts";

import { workflows } from "./project-store.ts";

import {
  canEdit,
  findIssue,
  issueById,
  issueStore,
  keyOf,
} from "./issues-store.ts";

import type { IssueChangeAction } from "@/lib/live/live-updates.ts";

import type { IssueRecord } from "./issues-store.ts";

function lineProblem(value: unknown, max: number, label: string) {
  if (typeof value !== "string" || value.trim() === "")
    return `Enter a ${label}.`;

  if (/[\r\n]/u.test(value)) return `Keep the ${label} on one line.`;

  if (value.length > max)
    return `Keep the ${label} to ${String(max)} characters or fewer.`;

  return null;
}

/**
 * A 422 for invalid fields, or null. `issue` is null on create, where the
 * title and summary are required.
 */
export function invalidEdit(
  body: Readonly<Record<string, unknown>>,
  issue: IssueRecord | null,
) {
  const errors: Record<string, string[]> = {};

  if (issue === null || "title" in body) {
    const message = lineProblem(body["title"], 200, "title");

    if (message) errors["title"] = [message];
  }

  if (issue === null || "summary" in body) {
    const message = lineProblem(body["summary"], 300, "summary");

    if (message) errors["summary"] = [message];
  }

  const assignee =
    "assigneeId" in body ? body["assigneeId"] : (issue?.assigneeId ?? null);

  const tracker = (body["type"] ?? issue?.type) === "tracker";

  if (body["readyForAgents"] === true && (assignee !== null || tracker))
    errors["readyForAgents"] = [
      tracker
        ? "Trackers cannot be marked ready for agents."
        : "Remove the assignee before marking the issue ready for agents.",
    ];

  if (Object.keys(errors).length === 0) return null;

  return problem(422, "Check the highlighted fields.", { errors });
}

/**
 * The API's 400 for a label list naming a label that is archived or not
 * in the catalogue, or null.
 */
export function labelProblem(labelIds: unknown) {
  if (!Array.isArray(labelIds)) return null;

  const active = new Set<string>(
    Object.values(issueLabels)
      .filter((label) => label.state === "active")
      .map((label) => label.id),
  );

  return labelIds.every((id) => typeof id === "string" && active.has(id))
    ? null
    : problem(400, "Labels must be active and belong to the organisation.");
}

/**
 * A state change's refusal, or null: like the API, a tracker's state is
 * derived from its sub-issues, and a state must be one of the project's
 * own and not a duplicate state (a duplicate is marked by linking it).
 */
function stateProblem(
  issue: IssueRecord,
  change: Readonly<Record<string, unknown>>,
) {
  const stateId = change["stateId"];

  if (stateId === undefined || stateId === null) return null;

  if ((change["type"] ?? issue.type) === "tracker")
    return problem(
      400,
      "Tracker state is derived. Confirm moving its open children.",
    );

  const state = (workflows[issue.projectKey] ?? []).find(
    (item) => item.id === stateId,
  );

  if (state === undefined || state.type === "duplicate")
    return problem(400, "Select a writable state from this project.");

  return null;
}

/** Why the persona may not make this edit, or null when it may, in the API's order. */
export function editProblem(
  issue: IssueRecord,
  change: Readonly<Record<string, unknown>>,
) {
  if (!canEdit(issue.projectKey))
    return problem(403, "You do not have permission to do that.");

  if (issue.archivedAt !== null)
    return problem(409, "Unarchive the issue and project before editing.");

  if (change["version"] !== issue.version)
    return problem(409, "The issue version is stale.", {
      currentVersion: issue.version,
    });

  // Like the API: a tracker has no estimate, so a change to one drops it.
  const tracker = (change["type"] ?? issue.type) === "tracker";

  const estimate =
    "estimate" in change ? change["estimate"] : (issue.estimate ?? null);

  if (tracker && estimate !== null)
    return problem(400, "Trackers cannot have an estimate.");

  const refused = stateProblem(issue, change);

  if (refused) return refused;

  const parentId = change["parentId"];

  if (typeof parentId === "string") {
    const parent = issueById(parentId);

    if (parent?.type !== "tracker" || parent.id === issue.id)
      return problem(422, "Check the highlighted fields.", {
        errors: { parentId: ["Choose a tracker."] },
      });
  }

  return invalidEdit(change, issue) ?? labelProblem(change["labelIds"]);
}

/** Tells open live streams that the issue changed. */
export function liveChange(issue: IssueRecord, action: IssueChangeAction) {
  const parent = issueById(issue.parentId);

  emitLive({
    event: "issueChanged",
    data: {
      projectKey: issue.projectKey,
      issueId: issue.id,
      identifier: keyOf(issue),
      parentIdentifier: parent ? keyOf(parent) : null,
      version: issue.version,
      action,
      actorType: signedInPerson().kind,
      occurredAt: new Date().toISOString(),
    },
  });
}

/** Publishes a project-only hint when another project's tracker group changed. */
export function liveTrackerEvidenceChange(tracker: IssueRecord) {
  const projects = new Set(
    issueStore()
      .issues.filter(
        (child) =>
          child.parentId === tracker.id &&
          child.archivedAt === null &&
          child.projectKey !== tracker.projectKey,
      )
      .map((child) => child.projectKey),
  );

  for (const projectKey of projects)
    emitLive({
      event: "projectEvidenceChanged",
      data: { projectKey },
      trackerProjectKey: tracker.projectKey,
    });
}

function insertionIndex(rows: readonly IssueRecord[], position: unknown) {
  if (position === undefined) return rows.length;

  if (
    typeof position === "object" &&
    position !== null &&
    Object.keys(position).length === 1
  ) {
    if ("at" in position && position.at === "first") return 0;

    if ("at" in position && position.at === "last") return rows.length;

    const before = "before" in position;

    const after = "after" in position ? position.after : undefined;
    const reference = before ? position.before : after;

    if (typeof reference === "string") {
      const anchor = findIssue(reference);

      if (!anchor) return problem(404, "Issue not found.");

      const index = rows.indexOf(anchor);

      if (index === -1)
        return problem(400, "Choose another issue in this list.");

      return before ? index : index + 1;
    }
  }

  return problem(400, "Choose one neighbour or one end of the list.");
}

/** Validate both lists before committing the write. Re-space the mock ranks
 * with the issue in one step, preserving neighbour versions and timestamps. */
export function savePositionedIssue(
  issue: IssueRecord,
  body: Readonly<Record<string, unknown>>,
  previous?: IssueRecord,
) {
  const project = body["projectPosition"];
  const sibling = body["subIssuePosition"];
  const reparented = issue.parentId !== previous?.parentId;

  if (sibling !== undefined && !issue.parentId)
    return problem(400, "Only a child issue has a sibling position.");

  if (issue.parentId && (sibling !== undefined || reparented)) {
    const parent = findIssue(issue.parentId);

    if (!parent) return problem(404, "Issue not found.");

    if (!canEdit(parent.projectKey))
      return problem(403, "You do not have permission to do that.");

    if (parent.archivedAt !== null || parent.id === issue.id)
      return problem(409, "The parent is archived or would create a cycle.");
  }

  const plans = [];

  for (const column of ["projectRank", "subIssueRank"] as const) {
    const isProject = column === "projectRank";
    const position = isProject ? project : sibling;

    if (!isProject && !issue.parentId) continue;

    if (position === undefined && previous && (isProject || !reparented))
      continue;

    const rows = issueStore()
      .issues.filter(
        (row) =>
          row.id !== issue.id &&
          (isProject
            ? row.projectKey === issue.projectKey
            : row.parentId === issue.parentId),
      )
      .toSorted((a, b) => a[column] - b[column]);

    const index = insertionIndex(rows, position);

    if (typeof index !== "number") return index;
    rows.splice(index, 0, issue);
    plans.push({ column, rows });
  }

  if (!issue.parentId) issue.subIssueRank = 0;

  for (const { column, rows } of plans)
    for (const [index, row] of rows.entries()) row[column] = index + 1;

  if (previous) Object.assign(previous, issue);
  else issueStore().issues.push(issue);

  return null;
}
