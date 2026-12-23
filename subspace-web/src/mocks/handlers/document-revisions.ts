import { HttpResponse, http } from "msw";

import { architectureHistory } from "@/mocks/fixtures/document-revisions.ts";
import {
  architectureId,
  projectDocuments,
} from "@/mocks/fixtures/documents.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

import { allRecords, canReadKey, projectOf } from "./decisions-store.ts";
import { issueDocuments, published } from "./documents-store.ts";
import { findIssue } from "./issues-store.ts";

import type {
  ProjectRevisionDetail,
  RevisionApprovalEvidence,
  RevisionApprovalStatus,
} from "@/integrations/documents/types.ts";

function projectRevisions(
  projectRef: string,
  documentId: string,
): readonly ProjectRevisionDetail[] {
  const project = readableProject(projectRef);

  const document = projectDocuments.find(
    (item) => item.projectKey === project?.key && item.id === documentId,
  );

  if (document === undefined) return [];

  const { projectKey: _key, ...detail } = document;

  const history =
    document.id === architectureId
      ? architectureHistory
      : [
          {
            number: document.revisionNumber,
            createdAt: "2026-11-15T10:00:00Z",
            authorUserId: null,
          },
        ];

  const original = history.map((entry) => ({
    ...detail,
    title: "title" in entry ? entry.title : detail.title,
    content: "content" in entry ? entry.content : detail.content,
    revisionNumber: entry.number,
    authorUserId: entry.authorUserId,
    createdAt: entry.createdAt,
    latestRevisionNumber: document.revisionNumber,
  }));

  const revisions = [...(published.get(documentId) ?? []), ...original];

  const latestRevisionNumber =
    revisions[0]?.revisionNumber ?? document.revisionNumber;

  return revisions.map((item) => ({ ...item, latestRevisionNumber }));
}

function approvalEvidence(
  record: ReturnType<typeof allRecords>[number],
  projectId: string,
): RevisionApprovalEvidence {
  const { status, selectedOptionId, answeredById, answeredAt } = record;

  const approval =
    record.choices?.designApproval ?? record.choices?.documentApproval;

  const approved =
    (status === "accepted" || status === "superseded") &&
    (selectedOptionId === "approve-design" ||
      selectedOptionId === "approve-document");

  const changes =
    status === "rejected" && selectedOptionId === "request-changes";

  const human = Object.values(people).some(
    (person) => person.id === answeredById && person.kind === "human",
  );

  return {
    decisionId: record.id,
    identifier: record.identifier,
    projectId,
    currentStatus: status,
    outcomes:
      (approved || changes) &&
      answeredById !== null &&
      answeredAt !== null &&
      human
        ? [
            {
              answer: approved ? "approved" : "changesRequested",
              answeredAt,
              answeredByUserId: answeredById,
              approvalProgress: record.approvalProgress,
              answerNotes: record.answerNotes,
              revisionNotes: changes ? (approval?.revisionNotes ?? null) : null,
            },
          ]
        : [],
  };
}

export const handlers = [
  http.get<{ project: string; documentId: string }>(
    "*/api/v1/projects/:project/documents/:documentId/revisions",
    mockRoute(({ params, request }) => {
      const revisions = projectRevisions(params.project, params.documentId);

      if (revisions.length === 0)
        return problem(404, "Document not found on this project.");

      const items = revisions.map(
        ({
          revisionNumber: number,
          title,
          createdAt,
          authorUserId,
          latestRevisionNumber,
        }) => ({
          number,
          title,
          createdAt,
          authorUserId,
          latestRevisionNumber,
        }),
      );

      return pageResponse(items, new URL(request.url));
    }),
  ),
  http.get<{ project: string; documentId: string; number: string }>(
    "*/api/v1/projects/:project/documents/:documentId/revisions/:number",
    mockRoute(({ params }) => {
      const revision = projectRevisions(params.project, params.documentId).find(
        (row) => String(row.revisionNumber) === params.number,
      );

      return revision === undefined
        ? problem(404, "Document not found on this project.")
        : HttpResponse.json(revision);
    }),
  ),
  http.get<{ reference: string; number: string }>(
    "*/api/v1/documents/:reference/revisions/:number/human-approval-status",
    mockRoute(({ params }) => {
      const reference = params.reference.toUpperCase();

      const document = issueDocuments.find(
        (item) =>
          item.reference === reference || item.id.toUpperCase() === reference,
      );

      const number = Number(params.number);

      if (
        document === undefined ||
        !findIssue(document.issueId) ||
        !document.revisions.some((item) => item.number === number)
      )
        return problem(404, "Document revision not found.");

      const required = document.approval !== null;

      const applies =
        required &&
        document.archivedAt === null &&
        number === document.revisions.at(-1)?.number;

      const approval = applies ? document.approval : null;

      return HttpResponse.json({
        revision: number,
        required,
        appliesToCurrentRevision: applies,
        satisfiesCurrentRule: applies ? approval?.status === "approved" : null,
        previousProject: false,
        status: approval?.status ?? "missing",
        decisionReference: approval?.decisionReference ?? null,
        mode: required ? "any" : null,
        approvers: required
          ? [people.ada, people.rui].map(({ id, displayName }) => ({
              userId: id,
              displayName,
              eligible: true,
              approved: approval?.status === "approved" && id === people.ada.id,
            }))
          : [],
        missingScreenshot: false,
      } satisfies RevisionApprovalStatus);
    }),
  ),
  http.get<{ reference: string; number: string }>(
    "*/api/v1/documents/:reference/revisions/:number/human-approval-evidence",
    mockRoute(({ params, request }) => {
      const reference = params.reference.toUpperCase();

      const document = issueDocuments.find(
        (item) =>
          item.reference === reference || item.id.toUpperCase() === reference,
      );

      const number = Number(params.number);

      if (
        document === undefined ||
        !findIssue(document.issueId) ||
        !document.revisions.some((item) => item.number === number)
      )
        return problem(404, "Document revision not found.");

      const items = allRecords()
        .flatMap((record) => {
          const target =
            record.choices?.designApproval ?? record.choices?.documentApproval;

          const project = projectOf(record.projectKey);

          return project !== undefined &&
            canReadKey(record.projectKey) &&
            target?.issueId === document.issueId &&
            target.documentId === document.id &&
            target.documentRevision === number
            ? [approvalEvidence(record, project.id)]
            : [];
        })
        .toSorted((a, b) => a.decisionId.localeCompare(b.decisionId));

      return pageResponse(items, new URL(request.url));
    }),
  ),
];
