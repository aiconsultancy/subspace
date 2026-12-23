/**
 * The decision lifecycle on the decision page: assignment, withdrawal and
 * the primary issue. A proposal's primary issue is the work issue it
 * belongs to: a linked issue in the decision's own project. Only a
 * proposed, ordinary proposal has one (never an approval). Who may change
 * it, or the assignment, is the API's `canReassign`; who may withdraw is
 * `canWithdraw`.
 */
import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage } from "@/lib/api/messages.ts";

import { approvalOf } from "./answering.ts";

import type {
  Decision,
  DecisionDetail,
  LinkedIssue,
  UpdateDecisionBody,
} from "@/integrations/decisions/types.ts";

export const lifecycleChanged =
  "This proposal changed while you were editing it. Check it, then try again.";

export const primaryIssueChanged =
  "This decision changed while you were choosing its primary issue. Check it, then try again.";

export const choosePrimaryIssue = "Choose the primary issue.";

type PrimaryFields = Pick<Decision, "status" | "primaryIssueId" | "issues">;

/** The linked issue named as primary, or null. */
export function linkedPrimaryIssue(
  decision: Pick<Decision, "primaryIssueId" | "issues">,
): LinkedIssue | null {
  const id = decision.primaryIssueId;

  if (id === null || id === undefined) return null;

  return decision.issues.items.find((issue) => issue.id === id) ?? null;
}

/** The issue whose screenshots the decision shows and keeps up to date. */
export function designIssueId(decision: DecisionDetail) {
  return (
    decision.choices?.designApproval?.issueId ??
    linkedPrimaryIssue(decision)?.id
  );
}

/** A proposed, ordinary proposal without a linked primary issue. */
export function primaryIssueMissing(
  decision: PrimaryFields & Pick<DecisionDetail, "choices">,
) {
  return (
    decision.status === "proposed" &&
    approvalOf(decision) === null &&
    linkedPrimaryIssue(decision) === null
  );
}

/** Whether to offer "Set primary issue". */
export function mayChoosePrimaryIssue(
  decision: PrimaryFields &
    Pick<DecisionDetail, "choices" | "canReassign" | "version">,
) {
  return (
    decision.canReassign === true &&
    Number.isInteger(decision.version) &&
    primaryIssueMissing(decision)
  );
}

/**
 * Whether a list row shows "No primary issue". A list item cannot tell an
 * approval from a proposal with options, so one with options is marked
 * only when `canReassign` shows it is ordinary.
 */
export function listShowsNoPrimaryIssue(
  item: PrimaryFields & Pick<Decision, "hasChoices" | "canReassign">,
) {
  return (
    item.status === "proposed" &&
    linkedPrimaryIssue(item) === null &&
    (item.hasChoices !== true || item.canReassign === true)
  );
}

/** Linked issues that can be primary: those in the decision's project. */
export function primaryCandidates(
  decision: Pick<Decision, "issues" | "projectKey">,
) {
  const prefix = `${decision.projectKey.toUpperCase()}-`;

  return decision.issues.items.filter((issue) =>
    issue.identifier.toUpperCase().startsWith(prefix),
  );
}

/**
 * Whether the decision lists every issue it links. The API lists the
 * first 50; linking another issue replaces the whole list, so it is only
 * safe when none is missing from it.
 */
export function listsEveryLink(decision: Pick<Decision, "issues">) {
  return decision.issues.count <= decision.issues.items.length;
}

/** Why a new issue cannot be linked as primary here. */
export const tooManyLinks =
  "This decision links more issues than are listed here, so choose one of the listed issues.";

/**
 * The update for a primary issue; a new one is linked in the same request.
 * Null for a new issue when the decision does not list every link, as the
 * replacement list would unlink the ones it leaves out.
 */
export function primaryIssueBody(
  decision: Pick<Decision, "issues">,
  version: number,
  issueId: string,
): UpdateDecisionBody | null {
  const linked = decision.issues.items.map((issue) => issue.id);

  if (linked.includes(issueId)) return { version, primaryIssueId: issueId };

  return listsEveryLink(decision)
    ? { version, primaryIssueId: issueId, issueIds: [...linked, issueId] }
    : null;
}

/** A typed issue key that could not be read. */
export function referenceProblem(
  key: string,
  error: unknown,
  what: "issue" | "decision",
) {
  const apiError = toApiError(error);

  return apiError.kind === "notFound"
    ? `${key.toUpperCase()} doesn’t exist, or you don’t have access to it.`
    : problemMessage(apiError, what);
}
