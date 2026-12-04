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

/** The update for a primary issue; a new one is linked in the same request. */
export function primaryIssueBody(
  decision: Pick<Decision, "issues">,
  version: number,
  issueId: string,
): UpdateDecisionBody {
  const linked = decision.issues.items.map((issue) => issue.id);

  return linked.includes(issueId)
    ? { version, primaryIssueId: issueId }
    : { version, primaryIssueId: issueId, issueIds: [...linked, issueId] };
}

/** How an editor shows a failed save. */
export type EditorFailure =
  /** 400 or 422: beside the field. */
  | { readonly kind: "field"; readonly message: string }
  /** 409 with a version: keep the editor and its input, re-read, say why. */
  | { readonly kind: "changed"; readonly message: string }
  /** 403: close, re-read and say why below the actions. */
  | { readonly kind: "stale"; readonly message: string }
  /** 404: the decision is gone, or access to it. */
  | { readonly kind: "gone" }
  /** Anything else (a refusal because of the decision's state): in the editor. */
  | { readonly kind: "form"; readonly message: string };

/** Sorts a failed save: field messages for `fields` first, in order. */
export function editorFailure(
  error: unknown,
  fields: readonly string[],
  changed: string,
): EditorFailure {
  const apiError = toApiError(error);

  switch (apiError.kind) {
    case "invalid": {
      const rank = (field: string) => {
        const index = fields.indexOf(field);

        return index === -1 ? fields.length : index;
      };

      const messages = Object.keys(apiError.fieldErrors)
        .toSorted((a, b) => rank(a) - rank(b) || a.localeCompare(b))
        .flatMap((field) => apiError.fieldErrors[field] ?? []);

      return {
        kind: "field",
        message: messages.length > 0 ? messages.join(" ") : apiError.message,
      };
    }

    case "versionConflict": {
      return { kind: "changed", message: changed };
    }

    case "forbidden": {
      return { kind: "stale", message: apiError.message };
    }

    case "notFound": {
      return { kind: "gone" };
    }

    default: {
      return { kind: "form", message: problemMessage(apiError, "decision") };
    }
  }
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
