/**
 * Issues: lists, groups, detail, create and edit, relations, and the
 * workflow states issue forms choose from. Scope follows the persona's
 * projects; writes check edit rights and the record's version.
 */
import { HttpResponse, http } from "msw";

import { issuePullRequests } from "@/mocks/fixtures/issues-pull-requests.ts";
import { isUuid, mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import {
  readableProject,
  readableProjects,
  signedInPerson,
} from "@/mocks/scope.ts";

import { workflows } from "./project-store.ts";

import {
  editProblem,
  invalidEdit,
  labelProblem,
  liveChange,
  liveTrackerEvidenceChange,
  savePositionedIssue,
} from "./issues-rules.ts";
import { entries } from "./issues-evidence-store.ts";
import { groupedIssues } from "./issues-groups.ts";
import { detailOf, relationsOf, summaryOf } from "./issues-shapes.ts";
import {
  canEdit,
  canRead,
  findIssue,
  issueById,
  issueStore,
  keyOf,
  nextId,
  recordActivity,
  stateOf,
} from "./issues-store.ts";

import type { IssueRecord } from "./issues-store.ts";

const priorityRank = [5, 1, 2, 3, 4];

function compareDueDates(a: string | null, b: string | null) {
  if (a === b) return 0;

  if (a === null) return 1;

  if (b === null) return -1;

  return a.localeCompare(b);
}

function hasAny(values: readonly string[], value: string) {
  return values.length === 0 || values.includes(value);
}

/** An assignee or owner filter as the API reads it: user ids, "me" and "none". */
function namesPerson(values: readonly string[], id: string | null, me: string) {
  return (
    values.length === 0 ||
    values.some(
      (value) =>
        (value === "none" && id === null) ||
        (value === "me" ? me : value) === id,
    )
  );
}

/** The issues `GET /issues` and `GET /issues/groups` return for a query. */
function matching(url: URL): IssueRecord[] | Response {
  const params = url.searchParams;
  const me = signedInPerson().id;
  const asked = params.get("project");
  const ids = params.getAll("projectIds").map((id) => id.toLowerCase());

  if (!ids.every((id) => isUuid(id)))
    return problem(400, "Invalid project ID.");

  const keys = new Set(
    readableProjects()
      .filter(({ id }) => ids.includes(id))
      .map(({ key }) => key),
  );

  const project = asked === null ? null : readableProject(asked);

  if (project === undefined) return problem(404, "Project not found.");

  const stateTypes = params.getAll("stateType");
  const states = params.getAll("stateId");

  // One state, by its ID.
  if (states.length > 1 || !states.every((state) => isUuid(state)))
    return problem(400, "The request contains invalid fields.");

  const priorities = params.getAll("priority");
  const labels = params.getAll("label");
  const milestones = params.getAll("milestone");
  const assignees = params.getAll("assignee");
  const owners = params.getAll("owner");
  const type = params.get("type");
  const hasEvidence = params.get("hasEvidence");

  if (hasEvidence !== null && hasEvidence !== "true" && hasEvidence !== "false")
    return problem(400, "Invalid evidence filter.");

  const issuesWithEvidence = new Set(
    [...entries.values()].map(({ issueId }) => issueId),
  );

  // Like the API: "none" asks for the issues without a parent, and a parent
  // that is missing or out of reach is an error, not an empty list.
  const parent = params.get("parent") ?? "";
  const named = parent !== "" && parent !== "none";
  const parentIssue = named ? findIssue(parent) : undefined;

  if (named && !parentIssue) return problem(404, "Issue not found.");

  const search = (params.get("q") ?? "").trim().toLocaleLowerCase("en-GB");
  const archived = params.get("includeArchived") === "true";

  const items = issueStore().issues.filter(
    (issue) =>
      canRead(issue) &&
      (project === null || issue.projectKey === project.key) &&
      (ids.length === 0 || keys.has(issue.projectKey)) &&
      (archived || issue.archivedAt === null) &&
      hasAny(stateTypes, stateOf(issue).type) &&
      hasAny(states, stateOf(issue).id) &&
      hasAny(priorities, String(issue.priority)) &&
      hasAny(milestones, issue.milestoneId ?? "none") &&
      (labels.length === 0 ||
        labels.some((label) => issue.labelIds.includes(label))) &&
      namesPerson(assignees, issue.assigneeId, me) &&
      namesPerson(owners, issue.ownerId, me) &&
      (params.get("subscribed") !== "true" || issue.followerIds.has(me)) &&
      (type === null || issue.type === type) &&
      (hasEvidence === null ||
        issuesWithEvidence.has(issue.id) === (hasEvidence === "true")) &&
      (!params.has("hasParent") ||
        (issue.parentId !== null) === (params.get("hasParent") === "true")) &&
      (parent === "" || issue.parentId === (parentIssue?.id ?? null)) &&
      (search === "" ||
        `${keyOf(issue)} ${issue.title} ${issue.summary ?? ""}`
          .toLocaleLowerCase("en-GB")
          .includes(search)),
  );

  const order = params.get("order");

  if (order === "priority")
    return items.toSorted(
      (a, b) =>
        (priorityRank[a.priority] ?? 5) - (priorityRank[b.priority] ?? 5) ||
        compareDueDates(a.dueDate, b.dueDate) ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.id.localeCompare(b.id),
    );

  if (order === "manual") {
    const rank = parentIssue ? "subIssueRank" : "projectRank";

    return items.toSorted(
      (a, b) => a[rank] - b[rank] || a.id.localeCompare(b.id),
    );
  }

  return items.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function readIssue(reference: string | readonly string[] | undefined) {
  return typeof reference === "string" ? findIssue(reference) : undefined;
}

const notFound = () =>
  problem(
    404,
    "This issue isn't available. It doesn't exist, or you don't have access to it.",
  );

function stringOrNull(value: unknown) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function createIssue(body: Record<string, unknown>) {
  const projectId = body["projectId"];

  const project = readableProjects().find((item) => item.id === projectId);

  if (!project)
    return problem(422, "Check the highlighted fields.", {
      errors: { projectId: ["Choose a project."] },
    });

  if (!canEdit(project.key))
    return problem(403, "You do not have permission to do that.");

  const invalid = invalidEdit(body, null) ?? labelProblem(body["labelIds"]);

  if (invalid) return invalid;

  const states = workflows[project.key] ?? [];
  const stateId = stringOrNull(body["stateId"]) ?? project.defaultStateId;
  const now = new Date().toISOString();
  const me = signedInPerson().id;
  const type = body["type"] === "tracker" ? "tracker" : "issue";

  const number =
    Math.max(
      0,
      ...issueStore()
        .issues.filter((issue) => issue.projectKey === project.key)
        .map((issue) => issue.number),
    ) + 1;

  const parent = issueById(stringOrNull(body["parentId"]));

  const issue: IssueRecord = {
    id: nextId(),
    number,
    projectRank: 0,
    subIssueRank: 0,
    projectKey: project.key,
    type,
    title: String(body["title"]).trim(),
    summary: stringOrNull(body["summary"]),
    description: stringOrNull(body["description"]),
    stateId: states.some((state) => state.id === stateId)
      ? stateId
      : project.defaultStateId,
    priority: typeof body["priority"] === "number" ? body["priority"] : 0,
    ownerId: signedInPerson().kind === "human" ? me : null,
    assigneeId: stringOrNull(body["assigneeId"]),
    createdById: me,
    labelIds: Array.isArray(body["labelIds"])
      ? body["labelIds"].filter((id): id is string => typeof id === "string")
      : [],
    parentId: type === "tracker" ? null : (parent?.id ?? null),
    dueDate: null,
    estimate: null,
    milestoneId: null,
    cycleNumber: null,
    readyForAgents: false,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    completedAt: null,
    canceledAt: null,
    archivedAt: null,
    archivedById: null,
    version: 1,
    followerIds: new Set([me]),
    followChoiceIds: new Set(),
  };

  const refusal = savePositionedIssue(issue, body);

  if (refusal) return refusal;
  liveChange(issue, "issueCreated");

  return HttpResponse.json(detailOf(issue), { status: 201 });
}

export const handlers = [
  http.get(
    "*/api/v1/issues",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const found = matching(url);

      if (found instanceof Response) return found;

      return pageResponse(
        found.map((issue) => summaryOf(issue)),
        url,
      );
    }),
  ),

  http.post(
    "*/api/v1/issues",
    mockRoute(async ({ request }) => {
      const body: unknown = await request.json();

      if (typeof body !== "object" || body === null)
        return problem(400, "Send a JSON object.");

      return createIssue({ ...body });
    }),
  ),

  http.get(
    "*/api/v1/issues/project-progress",
    mockRoute(({ request }) => {
      const params = new URL(request.url).searchParams;

      const items = readableProjects()
        .filter(({ key }) => params.getAll("keys").includes(key))
        .map(({ key }) => {
          const types = issueStore()
            .issues.filter(
              (issue) => issue.projectKey === key && issue.archivedAt === null,
            )
            .map((issue) => stateOf(issue).type)
            .filter((type) => type !== "duplicate" && type !== "canceled");

          return {
            key,
            done: types.filter((type) => type === "completed").length,
            total: types.length,
          };
        });

      return HttpResponse.json({ items });
    }),
  ),

  // Before `/issues/:reference`, which would look for an issue named "groups".
  http.get(
    "*/api/v1/issues/groups",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const found = matching(url);

      return found instanceof Response
        ? found
        : groupedIssues(found, url.searchParams);
    }),
  ),

  http.get(
    "*/api/v1/issues/:reference",
    mockRoute(({ params }) => {
      const issue = readIssue(params["reference"]);

      return issue ? HttpResponse.json(detailOf(issue)) : notFound();
    }),
  ),

  http.patch(
    "*/api/v1/issues/:reference",
    mockRoute(async ({ params, request }) => {
      const issue = readIssue(params["reference"]);

      if (!issue) return notFound();

      const body: unknown = await request.json();

      if (typeof body !== "object" || body === null)
        return problem(400, "Send a JSON object.");

      const change: Record<string, unknown> = { ...body };
      const refused = editProblem(issue, change);

      if (refused) return refused;

      const fields = Object.keys(change).filter((field) => field !== "version");
      const previousStateId = issue.stateId;
      const previousTitle = issue.title;
      const previousType = issue.type;

      const next = {
        ...issue,
        ...applyChange(issue, change),
        version: issue.version + 1,
        updatedAt: new Date().toISOString(),
      };

      const placementProblem = savePositionedIssue(next, change, issue);

      if (placementProblem) return placementProblem;

      const data: Record<string, unknown> = { fields };

      if (previousStateId !== issue.stateId) {
        data["previousStateId"] = previousStateId;
        data["stateId"] = issue.stateId;
      }

      recordActivity(issue, "issue.changed", signedInPerson().id, data);
      liveChange(issue, "issueUpdated");

      if (
        (previousType === "tracker" || issue.type === "tracker") &&
        (previousTitle !== issue.title || previousType !== issue.type)
      )
        liveTrackerEvidenceChange(issue);

      return HttpResponse.json(detailOf(issue));
    }),
  ),

  http.get(
    "*/api/v1/issues/:reference/pull-requests",
    mockRoute(({ params, request }) => {
      const issue = readIssue(params["reference"]);

      if (!issue) return notFound();

      return pageResponse(
        issuePullRequests[keyOf(issue)] ?? [],
        new URL(request.url),
      );
    }),
  ),

  http.get(
    "*/api/v1/issues/:reference/relations",
    mockRoute(({ params, request }) => {
      const issue = readIssue(params["reference"]);

      if (!issue) return notFound();

      return pageResponse(relationsOf(issue), new URL(request.url));
    }),
  ),

  http.get(
    "*/api/v1/projects/:reference/workflow-states",
    mockRoute(({ params, request }) => {
      const project = readableProject(String(params["reference"]));

      if (!project) return problem(404, "Project not found.");

      return pageResponse(workflows[project.key] ?? [], new URL(request.url));
    }),
  ),
];

function text(value: unknown) {
  return typeof value === "string" ? value : null;
}

/** The record's fields after an edit the rules accepted. */
function applyChange(
  issue: IssueRecord,
  change: Readonly<Record<string, unknown>>,
): Partial<IssueRecord> {
  const next: Partial<IssueRecord> = {};

  if ("title" in change) next.title = String(change["title"]).trim();

  if ("summary" in change) next.summary = text(change["summary"]);

  if ("description" in change) next.description = text(change["description"]);

  if ("priority" in change && typeof change["priority"] === "number")
    next.priority = change["priority"];

  if ("ownerId" in change) next.ownerId = text(change["ownerId"]);

  if ("assigneeId" in change) {
    next.assigneeId = text(change["assigneeId"]);

    if (next.assigneeId !== null) next.readyForAgents = false;
  }

  if ("readyForAgents" in change)
    next.readyForAgents = change["readyForAgents"] === true;

  if ("labelIds" in change && Array.isArray(change["labelIds"]))
    next.labelIds = change["labelIds"].filter(
      (id): id is string => typeof id === "string",
    );

  if ("dueDate" in change) next.dueDate = text(change["dueDate"]);

  if ("estimate" in change)
    next.estimate =
      typeof change["estimate"] === "number" ? change["estimate"] : null;

  if ("milestoneId" in change) next.milestoneId = text(change["milestoneId"]);

  if ("parentId" in change)
    next.parentId = issueById(text(change["parentId"]))?.id ?? null;

  if (change["type"] === "issue" || change["type"] === "tracker") {
    next.type = change["type"];

    if (next.type === "tracker") next.parentId = null;
  }

  if ("stateId" in change && typeof change["stateId"] === "string") {
    next.stateId = change["stateId"];

    const type = stateOf({ ...issue, stateId: change["stateId"] }).type;
    const now = new Date().toISOString();

    next.startedAt =
      type === "started" ? (issue.startedAt ?? now) : issue.startedAt;
    next.completedAt = type === "completed" ? now : null;
    next.canceledAt = type === "canceled" || type === "duplicate" ? now : null;
  }

  return next;
}
