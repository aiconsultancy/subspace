import { HttpResponse, http } from "msw";

import { people } from "@/mocks/fixtures/people.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";

import { allRecords, canReadKey, projectOf } from "./decisions-store.ts";
import {
  earlierRevisions,
  issueDocuments,
  readableProjectDocument,
} from "./documents-store.ts";
import { findIssue } from "./issues-store.ts";

import type {
  ProjectRevisionDetail,
  RevisionApprovalEvidence,
  RevisionApprovalStatus,
} from "@/integrations/documents/types.ts";

/** Every revision of a project's document, newest first; undefined if it can't be read. */
export function projectRevisions(
  documentId: string,
): readonly ProjectRevisionDetail[] | undefined {
  const document = readableProjectDocument(documentId)?.document;

  if (!document) return;

  const saves = [document, ...(earlierRevisions.get(documentId) ?? [])];

  const revisionId = (number: number) =>
    String(number).padStart(8, "0") + documentId.slice(8);

  const ids = saves.map((save) => revisionId(save.revisionNumber));

  return saves.map((save, index) => ({
    id: revisionId(save.revisionNumber),
    number: save.revisionNumber,
    savedAt: save.lastSavedAt,
    savedBy: save.lastSavedBy,
    isCurrent: index === 0,
    restoredFromRevisionId: null,
    restoredFromRevisionNumber: null,
    title: save.title,
    content: save.content,
    mentions: [],
    media: [],
    documentId,
    documentVersion: document.version,
    currentRevisionNumber: document.revisionNumber,
    isArchived: document.archivedAt !== null,
    olderRevisionId: ids[index + 1] ?? null,
    newerRevisionId: ids[index - 1] ?? null,
  }));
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
