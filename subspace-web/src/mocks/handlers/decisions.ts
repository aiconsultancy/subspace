/**
 * Decisions: the log and its counts, one decision and its revisions,
 * answering, withdrawing, reassigning, the primary issue and logging; and
 * the decision assignees `people.ts` serves. Scope follows `scope.ts`: a persona
 * sees decisions in the projects it can read.
 */
import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import {
  allRecords,
  canReadKey,
  findReadable,
  projectOf,
  toDetail,
  toItem,
  toRevisions,
} from "./decisions-store.ts";
import {
  changeAnswer,
  changeStatus,
  logDecision,
  mayAnswerIn,
  updateDecision,
} from "./decisions-writes.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import { isUuid, mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import type {
  ChangeAnswerBody,
  DecisionCounts,
  DecisionStatusBody,
  LogDecisionBody,
  UpdateDecisionBody,
} from "@/integrations/decisions/types.ts";
import type { FixtureDecision } from "@/mocks/fixtures/decision-seeds.ts";

const makerTypes = new Set(["human", "agent"]);

/* The API validates bodies against its schema; the mock checks only what tells them apart. */
function isLogBody(value: unknown): value is LogDecisionBody {
  return isRecord(value) && typeof value["projectId"] === "string";
}

function isStatusBody(value: unknown): value is DecisionStatusBody {
  return isRecord(value) && typeof value["status"] === "string";
}

function isAnswerBody(value: unknown): value is ChangeAnswerBody {
  return (
    isRecord(value) &&
    typeof value["reason"] === "string" &&
    typeof value["status"] === "string"
  );
}

function isUpdateBody(value: unknown): value is UpdateDecisionBody {
  return isRecord(value);
}

function unreadable() {
  return problem(400, "Send a JSON body.");
}

function matchesText(record: FixtureDecision, q: string) {
  const text = q.toLocaleLowerCase("en-GB");

  return [record.identifier, record.title, record.decision].some((value) =>
    value.toLocaleLowerCase("en-GB").includes(text),
  );
}

function matchesIssue(record: FixtureDecision, issue: string) {
  const wanted = issue.toUpperCase();

  return record.links.some(
    (link) =>
      link.id.toUpperCase() === wanted ||
      link.identifier.toUpperCase() === wanted,
  );
}

/** The decisions the persona can read that match the query, without status. */
function filtered(url: URL) {
  const query = url.searchParams;
  const reference = query.get("project")?.trim() ?? "";
  const project = projectOf(reference);

  if (reference !== "" && !project) return [];

  const projectIds = new Set(
    query.getAll("projectIds").map((id) => id.toLowerCase()),
  );

  const maker = query.get("madeByType") ?? "";
  const q = query.get("q")?.trim() ?? "";
  const issue = query.get("issue") ?? "";
  const tag = query.get("tag") ?? "";

  const assigneeId =
    query.get("assignedToMe") === "true"
      ? signedInPerson().id
      : (query.get("assigneeId") ?? "");

  return allRecords().filter(
    (record) =>
      canReadKey(record.projectKey) &&
      (!project || record.projectKey === project.key) &&
      (projectIds.size === 0 ||
        projectIds.has(projectOf(record.projectKey)?.id ?? "")) &&
      (maker === "" || record.madeByType === maker) &&
      (q === "" || matchesText(record, q)) &&
      (issue === "" || matchesIssue(record, issue)) &&
      (tag === "" || record.tags.includes(tag)) &&
      (assigneeId === "" || record.assigneeId === assigneeId.toLowerCase()),
  );
}

function queryProblem(url: URL) {
  const maker = url.searchParams.get("madeByType");
  const project = url.searchParams.get("project")?.trim() ?? "";

  if (!url.searchParams.getAll("projectIds").every((id) => isUuid(id)))
    return problem(400, "Use a UUID for each project.");

  if (maker !== null && !makerTypes.has(maker))
    return problem(400, "Use human or agent for madeByType.", {
      errors: { madeByType: ["Use human or agent."] },
    });

  if (project !== "" && !isUuid(project) && !projectOf(project))
    return problem(404, "Project not found.");

  return null;
}

function counts(records: readonly FixtureDecision[]): DecisionCounts {
  const of = (status: FixtureDecision["status"]) =>
    records.filter((record) => record.status === status).length;

  return {
    proposed: of("proposed"),
    accepted: of("accepted"),
    rejected: of("rejected"),
    superseded: of("superseded"),
    withdrawn: of("withdrawn"),
    total: records.length,
  };
}

function notFound() {
  return problem(404, "Decision not found.");
}

/** The saved record as the detail, or the write's problem as it is. */
function answer(outcome: FixtureDecision | Response) {
  return outcome instanceof Response
    ? outcome
    : HttpResponse.json(toDetail(outcome));
}

/** `GET /users?decisionAssignees=true&project=…`, answered by `people.ts`, which owns `/users`. */
export function decisionAssignees(url: URL) {
  const reference = url.searchParams.get("project");

  if (reference === null)
    return problem(400, "Choose a project to list decision assignees.");

  const project = projectOf(reference);

  if (!project || !canReadKey(project.key))
    return problem(404, "Project not found.");

  const items = everyone
    .filter((person) => mayAnswerIn(person.id, project))
    .map((person) => ({
      id: person.id,
      displayName: person.displayName,
      username: person.username,
      kind: person.kind,
      email: person.email,
      initiativeMemberships: null,
      ownedInitiativeIds: null,
      lastActiveAt: person.lastActiveAt,
    }));

  return pageResponse(items, url);
}

export const handlers = [
  http.get(
    "*/api/v1/decisions/counts",
    mockRoute(({ request }) => {
      const url = new URL(request.url);

      return queryProblem(url) ?? HttpResponse.json(counts(filtered(url)));
    }),
  ),

  http.get(
    "*/api/v1/decisions",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const wrong = queryProblem(url);

      if (wrong) return wrong;

      const statuses = url.searchParams.getAll("status");

      const items = filtered(url)
        .filter(
          (record) => statuses.length === 0 || statuses.includes(record.status),
        )
        .map((record) => toItem(record));

      return pageResponse(items, url);
    }),
  ),

  http.post(
    "*/api/v1/decisions",
    mockRoute(async ({ request }) => {
      const body: unknown = await request.json();

      if (!isLogBody(body)) return unreadable();

      const outcome = logDecision(body);

      return outcome instanceof Response
        ? outcome
        : HttpResponse.json(toDetail(outcome), { status: 201 });
    }),
  ),

  http.get<{ id: string }>(
    "*/api/v1/decisions/:id/revisions",
    mockRoute(({ params, request }) => {
      const record = findReadable(params.id);

      if (!record) return notFound();

      return pageResponse(toRevisions(record), new URL(request.url));
    }),
  ),

  http.put<{ id: string }>(
    "*/api/v1/decisions/:id/answer",
    mockRoute(async ({ params, request }) => {
      const record = findReadable(params.id);

      if (!record) return notFound();
      const body: unknown = await request.json();

      return isAnswerBody(body)
        ? answer(changeAnswer(record, body))
        : unreadable();
    }),
  ),

  http.put<{ id: string }>(
    "*/api/v1/decisions/:id/status",
    mockRoute(async ({ params, request }) => {
      const record = findReadable(params.id);

      if (!record) return notFound();

      const body: unknown = await request.json();

      return isStatusBody(body)
        ? answer(changeStatus(record, body))
        : unreadable();
    }),
  ),

  http.get<{ id: string }>(
    "*/api/v1/decisions/:id",
    mockRoute(({ params }) => {
      const record = findReadable(params.id);

      return record ? HttpResponse.json(toDetail(record)) : notFound();
    }),
  ),

  http.put<{ id: string }>(
    "*/api/v1/decisions/:id",
    mockRoute(async ({ params, request }) => {
      const record = findReadable(params.id);

      if (!record) return notFound();

      const body: unknown = await request.json();

      return isUpdateBody(body)
        ? answer(updateDecision(record, body))
        : unreadable();
    }),
  ),
];
