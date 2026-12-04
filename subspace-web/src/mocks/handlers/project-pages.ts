/**
 * What the project and document pages read besides their own areas: one
 * project by key, its trackers, its issue counts, and a document's issue
 * and approvals. Requests these routes do not cover fall through to the
 * issues area's handlers.
 */
import { HttpResponse, http } from "msw";

import {
  documentIssues,
  issueCounts,
  trackers,
} from "@/mocks/fixtures/project-pages.ts";
import { issueDocuments } from "@/mocks/fixtures/documents.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { readableProjects } from "@/mocks/scope.ts";

/** A readable project by key, archived ones included. */
export function readableProject(reference: string) {
  const wanted = reference.toUpperCase();

  return readableProjects().find(
    (project) => project.key === wanted || project.id === reference,
  );
}

function canReadIssue(projectKey: string) {
  return readableProject(projectKey) !== undefined;
}

/** A document's issue by key or ID, if the persona can read it. */
export function readableIssue(reference: string) {
  const wanted = reference.toUpperCase();

  const found = documentIssues.find(
    (issue) => issue.identifier === wanted || issue.id === reference,
  );

  return found && canReadIssue(found.projectKey) ? found : undefined;
}

function knownIssue(reference: string) {
  const wanted = reference.toUpperCase();

  return documentIssues.some(
    (issue) => issue.identifier === wanted || issue.id === reference,
  );
}

const stateTypes = [
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
  "duplicate",
] as const;

export const handlers = [
  http.get<{ reference: string }>(
    "*/api/v1/projects/:reference",
    mockRoute(({ params }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");

      return HttpResponse.json(project);
    }),
  ),

  http.get(
    "*/api/v1/issues/groups",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const projectKey = (url.searchParams.get("project") ?? "").toUpperCase();

      const countsOnly =
        url.searchParams.get("groupBy") === "stateType" &&
        url.searchParams.get("limitPerGroup") === "0" &&
        projectKey !== "";

      if (!countsOnly) return;

      if (!canReadIssue(projectKey)) return problem(404, "Project not found.");

      const counts = issueCounts[projectKey] ?? {};

      return HttpResponse.json({
        groupBy: "stateType",
        groups: stateTypes.flatMap((stateType) => {
          const count = counts[stateType] ?? 0;

          return count === 0
            ? []
            : [
                {
                  stateId: null,
                  stateType,
                  count,
                  items: [],
                  nextCursor: null,
                },
              ];
        }),
      });
    }),
  ),

  http.get(
    "*/api/v1/issues",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const projectKey = (url.searchParams.get("project") ?? "").toUpperCase();

      if (url.searchParams.get("type") !== "tracker" || projectKey === "")
        return;

      if (!canReadIssue(projectKey)) return problem(404, "Project not found.");

      return paginate(
        trackers.filter((tracker) => tracker.projectKey === projectKey),
        url,
      );
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/issues/:reference/human-approval-status",
    mockRoute(({ params }) => {
      if (!knownIssue(params.reference)) return;

      const issue = readableIssue(params.reference);

      if (!issue) return problem(404, "Issue not found.");

      const items = issueDocuments.flatMap((document) => {
        const latest = document.revisions.at(-1);

        return document.issueId === issue.id &&
          document.approval !== null &&
          latest
          ? [
              {
                documentId: document.id,
                documentReference: document.reference,
                documentType: document.type,
                title: latest.title,
                revision: latest.number,
                ...document.approval,
              },
            ]
          : [];
      });

      return HttpResponse.json({
        items,
        allMet: items.every((item) => item.status === "approved"),
        frontendDesignRequired: false,
      });
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/issues/:reference",
    mockRoute(({ params }) => {
      if (!knownIssue(params.reference)) return;

      const issue = readableIssue(params.reference);

      if (!issue) return problem(404, "Issue not found.");

      return HttpResponse.json(issue);
    }),
  ),
];
