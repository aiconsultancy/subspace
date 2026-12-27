/**
 * `GET /issues/groups`: the issues that a query finds, grouped by the states
 * of one project or by state type. This file sorts before `issues.ts`, whose
 * `/issues/{reference}` would take the request for an issue named "groups".
 */
import { HttpResponse, http } from "msw";

import { mockRoute, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

import { matching } from "./issues.ts";
import { summaryOf } from "./issues-shapes.ts";
import { stateOf } from "./issues-store.ts";
import { workflows } from "./project-store.ts";

import type { StateType } from "@/lib/format/statuses.ts";
import type { IssueRecord } from "./issues-store.ts";

/** State types in the order the API groups them. */
const stateTypes: readonly StateType[] = [
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
  "duplicate",
];

const finishedTypes = new Set<StateType>([
  "completed",
  "canceled",
  "duplicate",
]);

/** A project's states as the API groups them: by type, then by position. */
function statesOf(project: string) {
  const states = workflows[readableProject(project)?.key ?? ""] ?? [];

  return states.toSorted(
    (a, b) =>
      stateTypes.indexOf(a.type) - stateTypes.indexOf(b.type) ||
      a.position - b.position,
  );
}

/**
 * A group with its first issues, up to `limit`. The list gives the rest from
 * `nextCursor`, and like the API, all the issues of a finished state.
 */
function groupOf(
  stateId: string | null,
  stateType: StateType,
  found: readonly IssueRecord[],
  limit: number,
) {
  const page = finishedTypes.has(stateType) ? 0 : limit;

  return {
    stateId,
    stateType,
    count: found.length,
    items: found.slice(0, page).map((issue) => summaryOf(issue)),
    nextCursor: page > 0 && page < found.length ? String(page) : null,
  };
}

function groupedIssues(found: readonly IssueRecord[], query: URLSearchParams) {
  const groupBy = query.get("groupBy");
  const project = query.get("project");
  const limit = Number(query.get("limitPerGroup") ?? "25");

  if (
    (groupBy !== "state" && groupBy !== "stateType") ||
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > 25
  )
    return problem(400, "The request contains invalid fields.");

  if (groupBy === "stateType")
    return HttpResponse.json({
      groupBy,
      // Every type, with those that hold no issue.
      groups: stateTypes.map((stateType) =>
        groupOf(
          null,
          stateType,
          found.filter((issue) => stateOf(issue).type === stateType),
          limit,
        ),
      ),
    });

  if (project === null) return problem(400, "State groups require a project.");

  return HttpResponse.json({
    groupBy,
    groups: statesOf(project).map(({ id, type }) =>
      groupOf(
        id,
        type,
        found.filter((issue) => stateOf(issue).id === id),
        limit,
      ),
    ),
  });
}

export const handlers = [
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
];
