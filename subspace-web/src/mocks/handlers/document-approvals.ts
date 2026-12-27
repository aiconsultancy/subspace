/**
 * Whether a document has the approvals its project asks for: the project's
 * current rules read against the decisions, as the API's
 * `document-approval-evidence/status.ts` and `human-approvals/policy.ts` do.
 * No sample issue has the "frontend" label, so the rules that depend on it
 * (a screenshot in every design) never apply here.
 */
import { candidates } from "./approval-policy.ts";
import { allRecords, projectOf } from "./decisions-store.ts";
import { issueDocuments } from "./documents-store.ts";
import { findIssue } from "./issues-store.ts";

import type {
  HumanApprovalStatus,
  RevisionApprovalStatus,
} from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { FixtureDecision } from "@/mocks/fixtures/decision-seeds.ts";
import type { FixtureIssueDocument } from "@/mocks/fixtures/document-seeds.ts";
import type { IssueRecord } from "./issues-store.ts";

/** The key a project's rules use: the organisation's own type, or the review kind. */
function approvalType(document: FixtureIssueDocument) {
  return document.documentTypeId ?? document.type;
}

function approveOption(document: FixtureIssueDocument) {
  return document.type === "design" ? "approve-design" : "approve-document";
}

function isRequired(project: Project, document: FixtureIssueDocument) {
  return project.requiredHumanApprovalTypes.includes(approvalType(document));
}

/** The decisions that ask for this revision's approval, newest first. */
function approvalsOf(document: FixtureIssueDocument, revision: number) {
  return allRecords()
    .filter((record) => {
      const target =
        document.type === "design"
          ? record.choices?.designApproval
          : record.choices?.documentApproval;

      return (
        record.status !== "withdrawn" &&
        target?.documentId === document.id &&
        target.documentRevision === revision
      );
    })
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function statusOf(
  decision: FixtureDecision | undefined,
  approve: string,
): RevisionApprovalStatus["status"] {
  if (!decision) return "missing";

  if (decision.status === "proposed") return "proposed";

  return decision.selectedOptionId === approve
    ? "approved"
    : "changesRequested";
}

/** Votes count only while the rule they were cast under is the current one. */
function currentVotes(
  rule: Project["humanApprovalRules"][string] | undefined,
  decision: FixtureDecision | undefined,
  approved: boolean,
): readonly string[] {
  if (!rule)
    return approved && decision?.answeredById ? [decision.answeredById] : [];

  const progress = decision?.approvalProgress;

  return rule.ruleVersion && rule.ruleVersion === progress?.ruleVersion
    ? progress.approvedBy
    : [];
}

/** `GET /documents/{reference}/revisions/{number}/human-approval-status`. */
export function revisionApprovalStatus(
  document: FixtureIssueDocument,
  revision: number,
): RevisionApprovalStatus | undefined {
  const issue = findIssue(document.issueId);
  const project = issue && projectOf(issue.projectKey);

  if (!issue || !project) return undefined;

  const type = approvalType(document);
  const required = isRequired(project, document);

  const applies =
    required &&
    !project.archived &&
    document.archivedAt === null &&
    document.revisions.at(-1)?.number === revision;

  const [decision] = approvalsOf(document, revision);
  const status = statusOf(decision, approveOption(document));
  const rule = required ? project.humanApprovalRules[type] : undefined;
  const single = required ? project.humanApprovalApprovers[type] : undefined;

  const votes = applies
    ? currentVotes(rule, decision, status === "approved")
    : [];

  const eligible = candidates(project);

  const approvers = (rule?.approvers ?? (single ? [single] : [])).map((id) => {
    const person = eligible.find((item) => item.id === id);

    return {
      userId: id,
      displayName: person?.displayName ?? null,
      eligible: person !== undefined,
      approved: votes.includes(id),
    };
  });

  const mode = rule?.mode ?? (single ? ("any" as const) : null);

  const met =
    mode === null ||
    (mode === "all"
      ? approvers.every(({ approved }) => approved)
      : approvers.some(({ approved }) => approved));

  return {
    revision,
    required,
    appliesToCurrentRevision: applies,
    satisfiesCurrentRule: applies ? status === "approved" && met : null,
    previousProject: false,
    status,
    decisionReference: decision?.identifier ?? null,
    mode,
    approvers,
    missingScreenshot: false,
  };
}

/** `GET /issues/{reference}/human-approval-status`. */
export function issueApprovalStatus(issue: IssueRecord): HumanApprovalStatus {
  const project = projectOf(issue.projectKey);

  const items = issueDocuments.flatMap((document) => {
    const latest = document.revisions.at(-1);

    if (
      !project ||
      !latest ||
      document.issueId !== issue.id ||
      document.archivedAt !== null ||
      !isRequired(project, document)
    )
      return [];

    const [decision] = approvalsOf(document, latest.number);

    return [
      {
        documentId: document.id,
        documentReference: document.reference,
        documentType: approvalType(document),
        title: latest.title,
        revision: latest.number,
        status: statusOf(decision, approveOption(document)),
        decisionReference: decision?.identifier ?? null,
      },
    ];
  });

  return {
    items,
    frontendDesignRequired: false,
    allMet: items.every(({ status }) => status === "approved"),
  };
}
