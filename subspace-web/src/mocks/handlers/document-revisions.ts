/**
 * People's approval of documents: the status and evidence of one revision,
 * and what an issue's documents still need
 * (`/issues/{reference}/human-approval-status`).
 */
import { HttpResponse, http } from "msw";

import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";

import {
  allRecords,
  canReadKey,
  member,
  projectOf,
} from "./decisions-store.ts";
import {
  issueApprovalStatus,
  revisionApprovalStatus,
} from "./document-approvals.ts";
import { issueDocuments } from "./documents-store.ts";
import { findIssue } from "./issues-store.ts";

import type { RevisionApprovalEvidence } from "@/integrations/documents/types.ts";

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

  const human = member(answeredById)?.kind === "human";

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

      const status = revisionApprovalStatus(document, number);

      return status
        ? HttpResponse.json(status)
        : problem(404, "Document revision not found.");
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
  http.get<{ reference: string }>(
    "*/api/v1/issues/:reference/human-approval-status",
    mockRoute(({ params }) => {
      const issue = findIssue(params.reference);

      if (!issue)
        return problem(
          404,
          "This issue isn't available. It doesn't exist, or you don't have access to it.",
        );

      return HttpResponse.json(issueApprovalStatus(issue));
    }),
  ),
];
