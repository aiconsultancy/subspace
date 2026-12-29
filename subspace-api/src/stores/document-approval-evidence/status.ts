import { Effect, Option, Schema } from "effect";
import { approveDesign, approveDocument } from "../../decision-constants";
import { approvalType } from "../../document-approval-policy";
import {
  ApprovalProgress,
  ApprovalRuleMode,
  type HumanApprovalRules,
} from "../../human-approval-rules";
import { Version } from "../../initiative-contract";
import { problem } from "../../problems";
import { NullableString, Uuid } from "../../validation";
import type { approvalCandidatesWith } from "../approval-approvers/policy";
import type { DocumentReadStore } from "../document-reads/contract";
import { requireRevisionRow } from "../document-reads/policy";
import type { HumanApprovalReads } from "../human-approvals/contract";
import {
  ApprovalItem,
  hasDesignApprovalEvidenceWith,
  hasFrontendLabelWith,
} from "../human-approvals/policy";
import type { approvalEvidenceReads } from "./queries";

export const RevisionApprovalStatus = Schema.Struct({
  revision: Version,
  required: Schema.Boolean,
  appliesToCurrentRevision: Schema.Boolean,
  satisfiesCurrentRule: Schema.NullOr(Schema.Boolean),
  previousProject: Schema.Boolean,
  status: ApprovalItem.fields.status,
  decisionReference: ApprovalItem.fields.decisionReference,
  missingScreenshot: Schema.Boolean,
  mode: Schema.NullOr(ApprovalRuleMode),
  approvers: Schema.Array(
    Schema.Struct({
      userId: Uuid,
      displayName: NullableString,
      eligible: Schema.Boolean,
      approved: Schema.Boolean,
    }),
  ),
});

const decodeProgress = Schema.decodeUnknownOption(Schema.fromJsonString(ApprovalProgress));

export type CandidateLookup = (
  initiativeId: string | null,
  projectId: string,
) => ReturnType<typeof approvalCandidatesWith>;

function currentVotes(
  rule: HumanApprovalRules[string] | undefined,
  stored: unknown,
  actor: string | null | undefined,
): readonly string[] {
  if (!rule) return actor ? [actor] : [];
  const progress = Option.getOrNull(decodeProgress(stored));
  if (!rule.ruleVersion || rule.ruleVersion !== progress?.ruleVersion) return [];
  return progress.approvedBy;
}

/** Evaluate today's rule without rewriting the answer or its original reviewer group. */
export function revisionApprovalStatusWith(
  docs: DocumentReadStore,
  reads: ReturnType<typeof approvalEvidenceReads>,
  approvals: HumanApprovalReads,
  candidates: CandidateLookup,
  reference: string,
  revision: number,
) {
  return Effect.gen(function* () {
    const { doc } = yield* requireRevisionRow(docs, reference, revision);
    const project = yield* reads.currentProject(doc.issueId);
    if (!project) return yield* Effect.fail(problem(404, "Document not found."));
    const design = doc.type === "design";
    const type = approvalType(doc);
    const required =
      project.types.includes(type) ||
      (design &&
        project.frontend &&
        (yield* hasFrontendLabelWith(approvals, yield* approvals.issueLabelIds(doc.issueId))));
    const appliesToCurrentRevision =
      required && project.active && !doc.archivedAt && doc.currentRevision === revision;
    const missingScreenshot =
      appliesToCurrentRevision &&
      design &&
      !(yield* hasDesignApprovalEvidenceWith(approvals, {
        issueId: doc.issueId,
        documentId: doc.id,
        documentRevision: revision,
      }));
    const target = { documentId: doc.id, issueId: doc.issueId, revision, design };
    const [decision] = yield* reads.latestDecision(target, project.id);
    const previousProject = !!decision && decision.projectId !== project.id;
    const status = !decision
      ? "missing"
      : decision.status === "proposed"
        ? "proposed"
        : decision.option === (design ? approveDesign : approveDocument)
          ? "approved"
          : "changesRequested";
    const rule = required ? project.rules[type] : undefined;
    const single = required ? project.singles[type] : undefined;
    const ids = rule?.approvers ?? (single ? [single] : []);
    const votes =
      appliesToCurrentRevision && !previousProject
        ? currentVotes(rule, decision?.progress, status === "approved" ? decision?.actor : null)
        : [];
    const eligible = ids.length ? yield* candidates(project.initiativeId, project.id) : [];
    const approvers = ids.map((userId) => {
      const candidate = eligible.find((person) => person.userId === userId);
      return {
        userId,
        displayName: candidate?.displayName ?? null,
        eligible: !!candidate,
        approved: votes.includes(userId),
      };
    });
    const mode = rule?.mode ?? (single ? "any" : null);
    const met =
      mode === null ||
      (mode === "all" ? approvers.every((a) => a.approved) : approvers.some((a) => a.approved));
    return {
      revision,
      required,
      appliesToCurrentRevision,
      missingScreenshot,
      mode,
      approvers,
      previousProject,
      status,
      decisionReference: decision?.identifier ?? null,
      satisfiesCurrentRule: appliesToCurrentRevision
        ? status === "approved" && !previousProject && !missingScreenshot && met
        : null,
    } satisfies typeof RevisionApprovalStatus.Type;
  });
}
