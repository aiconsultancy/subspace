import { expect, test } from "bun:test";
import { Effect } from "effect";
import { approveDocument, requestDesignChanges } from "../src/decision-constants";
import {
  canAnswerDecisionWith,
  requireDecisionAnswerWith,
  type ApprovalReads,
} from "../src/stores/decision-access/policy";

test("a named approver is checked by custom document type and must remain eligible", async () => {
  const issueId = crypto.randomUUID();
  const documentId = crypto.randomUUID();
  const documentTypeId = crypto.randomUUID();
  const initiativeId = crypto.randomUUID();
  const approver = { id: crypto.randomUUID(), role: "member", agentRank: null } as const;
  const other = { ...approver, id: crypto.randomUUID() };
  const project = {
    archivedAt: null,
    id: crypto.randomUUID(),
    initiativeId,
    requiredHumanApprovalTypes: [documentTypeId],
    humanApprovalApprovers: { [documentTypeId]: approver.id },
    humanApprovalRules: {},
  };
  const decision = {
    recordedById: other.id,
    madeByType: "agent",
    projectId: crypto.randomUUID(),
    version: 1,
    approvalProgress: null,
    status: "proposed",
    choices: {
      options: [
        { id: approveDocument, label: "Approve" },
        { id: requestDesignChanges, label: "Request changes" },
      ],
      recommendedOptionId: approveDocument,
      documentApproval: { documentId, issueId, documentRevision: 1 },
    },
  } as const;
  const reads: ApprovalReads = {
    canReadTarget: () => Effect.succeed(true),
    currentDocument: () => Effect.succeed({ type: "general", documentTypeId, reference: "DOC-1" }),
    isCandidate: (initiative, user) =>
      Effect.succeed(initiative === initiativeId && user === approver.id),
    documentType: () => Effect.succeed({ type: "general", documentTypeId }),
    member: () => Effect.succeed(undefined),
    hasDesignEvidence: () => Effect.succeed(true),
  };

  expect(
    await Effect.runPromise(canAnswerDecisionWith(reads, approver, null, decision, project)),
  ).toBe(true);
  expect(
    await Effect.runPromise(canAnswerDecisionWith(reads, other, null, decision, project)),
  ).toBe(false);
  const changedRoster = { ...reads, isCandidate: () => Effect.succeed(false) };
  expect(
    await Effect.runPromise(
      Effect.flip(requireDecisionAnswerWith(changedRoster, approver, null, decision, project)),
    ),
  ).toMatchObject({ status: 403 });
});
