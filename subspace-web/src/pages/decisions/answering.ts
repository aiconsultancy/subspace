/**
 * How a proposed decision is answered (`PUT /decisions/{id}/status`):
 *
 * - a plain proposal is accepted or rejected;
 * - a proposal with options takes one option or a custom answer, or is rejected
 *   without one; an option may ask for notes, optionally or always;
 * - a design or document approval is signed off with its approve option or
 *   sent back with "request-changes" and written notes; it has no Reject;
 * - Answer and Reject carry an optional comment on any proposal, required
 *   only by an option that asks for notes;
 * - under a project's reviewer rule an approval is a reviewer's vote: it
 *   carries the rule's version, so a vote under a changed rule is refused,
 *   and signing off takes no comment (feedback goes with Request changes).
 *
 * Whether the person may answer at all is the API's `canAnswer`.
 * Changing an answer requires `canChangeAnswer`, a reason and a version.
 */
import { writeProblem } from "@/lib/api/messages.ts";

import type { ApiError } from "@/lib/api/errors.ts";
import type {
  ApprovalTarget,
  ChangeAnswerBody,
  DecisionDetail,
  DecisionOption,
  DecisionStatusBody,
} from "@/integrations/decisions/types.ts";

/** An option ID starts with a lower-case letter or digit, so this is UI-only. */
export const customOption: DecisionOption = {
  id: ":custom",
  label: "Custom answer",
};

export type AnswerMode = "new" | "change" | "reopen";

export const requestChanges = "request-changes";

/** The longest comment, notes or revision notes the API takes. */
export const notesLimit = 2000;

export const notesRequired = "Add notes for this option.";
export const notesNotTaken = "This answer doesn't take notes.";

/**
 * Said when a comment was typed before a reviewer rule came in: the form no
 * longer shows it, and the API takes none with a sign-off under a rule.
 */
export const commentNotSent =
  "Comments aren’t taken for sign-offs under this rule, so your comment wasn’t sent. Answer again to sign off without it.";

/** The option the person chose is no longer on the proposal. */
export function optionGone(label: string) {
  return `“${label}” is no longer offered. Choose another option.`;
}

export const changedWhileAnswering =
  "This decision changed while you were answering. Check it, then answer again.";

export const answeredMeanwhile =
  "This decision was answered while you were answering.";

export type AnswerKind = "plain" | "choices" | "approval";

export interface Approval {
  readonly kind: "design" | "document";
  readonly target: ApprovalTarget;
  /** `approve-design` or `approve-document`. */
  readonly approveId: string;
}

type WithChoices = Pick<DecisionDetail, "choices">;

type WithRule = WithChoices & Pick<DecisionDetail, "approvalProgress">;

/** The reviewer rule an approval is voted under, if the project sets one. */
export function ruleVersionOf(decision: WithRule) {
  return approvalOf(decision) === null
    ? null
    : (decision.approvalProgress?.ruleVersion ?? null);
}

export function approvalOf(decision: WithChoices): Approval | null {
  const design = decision.choices?.designApproval;
  const document = decision.choices?.documentApproval;

  if (design)
    return { kind: "design", target: design, approveId: "approve-design" };

  if (document)
    return {
      kind: "document",
      target: document,
      approveId: "approve-document",
    };

  return null;
}

export function answerKind(decision: WithChoices): AnswerKind {
  if (approvalOf(decision)) return "approval";

  return (decision.choices?.options.length ?? 0) > 0 ? "choices" : "plain";
}

/** Only offer actions the response expressly allows, with readable choices. */
export function mayAnswer(decision: DecisionDetail) {
  return (
    decision.status === "proposed" &&
    decision.canAnswer &&
    (!decision.hasChoices || Boolean(decision.choices))
  );
}

export function mayRevise(decision: DecisionDetail) {
  return (
    (decision.status === "accepted" || decision.status === "rejected") &&
    decision.canChangeAnswer &&
    !decision.project.archived &&
    (!decision.hasChoices || Boolean(decision.choices))
  );
}

/** The recommended option if offered, otherwise the first. */
export function defaultOptionId(decision: WithChoices) {
  const choices = decision.choices;
  const first = choices?.options[0];

  if (!choices || !first) return null;

  return choices.options.some(
    (option) => option.id === choices.recommendedOptionId,
  )
    ? choices.recommendedOptionId
    : first.id;
}

export function optionById(decision: WithChoices, id: string | null) {
  if (id === customOption.id && answerKind(decision) === "choices")
    return customOption;

  return decision.choices?.options.find((option) => option.id === id) ?? null;
}

function notesRule(option: DecisionOption | null) {
  const notes = option?.notes;

  return notes === "optional" || notes === "required" ? notes : null;
}

/**
 * Whether the form asks for notes with this option, and whether they are
 * required; null when it shows no notes box (a reviewer's sign-off).
 */
export function notesAskedFor(
  decision: WithRule,
  optionId: string | null,
): "optional" | "required" | null {
  if (answerKind(decision) === "approval" && optionId === requestChanges)
    return "required";

  if (
    ruleVersionOf(decision) !== null &&
    optionId === approvalOf(decision)?.approveId
  )
    return null;

  return notesRule(optionById(decision, optionId)) === "required"
    ? "required"
    : "optional";
}

/** The notes box's label for a rule. */
export function notesLabel(
  decision: WithChoices,
  optionId: string | null,
  rule: "optional" | "required",
) {
  if (answerKind(decision) === "approval" && optionId === requestChanges)
    return "What should change? (required)";

  return rule === "required"
    ? "Comment (required to answer)"
    : "Comment (optional)";
}

export interface AnswerDraft {
  readonly action: "accept" | "reject";
  readonly custom?: string;
  readonly optionId: string | null;
  readonly notes: string;
}

export interface AnswerProblem {
  /** Where the message shows: under the options, on the notes box, or by the buttons. */
  readonly field: "option" | "notes" | "action" | "custom" | "reason";
  readonly message: string;
}

export type BuiltAnswer =
  | { readonly ok: true; readonly body: DecisionStatusBody }
  | { readonly ok: false; readonly problem: AnswerProblem };

function fail(field: AnswerProblem["field"], message: string): BuiltAnswer {
  return { ok: false, problem: { field, message } };
}

function tooLong(notes: string) {
  return notes.length > notesLimit || notes.includes("\0");
}

const tooLongMessage = `Keep the notes to ${notesLimit.toLocaleString("en-GB")} characters.`;

function approvalAnswer(
  approval: Approval,
  draft: AnswerDraft,
  version: number,
  ruleVersion: string | null,
): BuiltAnswer {
  const notes = draft.notes.trim();
  // A vote under a reviewer rule names the rule it was cast under.
  const rule = ruleVersion === null ? {} : { approvalRuleVersion: ruleVersion };

  if (draft.action === "reject" || draft.optionId === null)
    return fail("option", "Approve this revision or ask for changes.");

  if (draft.optionId === requestChanges) {
    if (notes === "") return fail("notes", "Say what should change.");

    if (tooLong(notes)) return fail("notes", tooLongMessage);

    return {
      ok: true,
      body: {
        status: "rejected",
        selectedOptionId: requestChanges,
        revisionNotes: notes,
        version,
        ...rule,
      },
    };
  }

  if (draft.optionId !== approval.approveId)
    return fail("option", "Approve this revision or ask for changes.");

  if (tooLong(notes)) return fail("notes", tooLongMessage);

  const body: DecisionStatusBody = {
    status: "accepted",
    selectedOptionId: approval.approveId,
    version,
    ...rule,
  };

  // A reviewer's sign-off takes no comment; it is not offered one.
  if (notes !== "" && ruleVersion === null) body.answerNotes = notes;

  return { ok: true, body };
}

/**
 * The status request for a draft answer, or what is wrong with it. The
 * version and reviewer rule are the ones the person answered from.
 */
export function buildAnswer(
  decision: Pick<DecisionDetail, "choices" | "version" | "approvalProgress">,
  draft: AnswerDraft,
): BuiltAnswer {
  const approval = approvalOf(decision);

  if (approval)
    return approvalAnswer(
      approval,
      draft,
      decision.version,
      ruleVersionOf(decision),
    );

  const kind = answerKind(decision);
  const option = optionById(decision, draft.optionId);
  const notes = draft.notes.trim();

  if (tooLong(notes)) return fail("notes", tooLongMessage);

  const body: DecisionStatusBody = {
    status: draft.action === "reject" ? "rejected" : "accepted",
    version: decision.version,
  };

  if (notes !== "") body.answerNotes = notes;

  if (draft.action === "reject") return { ok: true, body };

  if (draft.optionId === customOption.id) {
    const custom = draft.custom ?? "";

    if (kind !== "choices" || !custom.trim() || tooLong(custom))
      return fail("custom", "Write an answer of up to 2,000 characters.");

    return { ok: true, body: { ...body, customAnswer: custom.trim() } };
  }

  if (kind === "plain") return { ok: true, body };

  if (!option) return fail("option", "Choose one of the options.");

  if (notesRule(option) === "required" && notes === "")
    return fail("notes", notesRequired);

  return { ok: true, body: { ...body, selectedOptionId: option.id } };
}

/** A replacement is a complete answer. A reopening carries no answer fields. */
export function buildResponse(
  decision: DecisionDetail,
  draft: AnswerDraft,
  mode: AnswerMode,
  reason: string,
): BuiltAnswer | { readonly ok: true; readonly body: ChangeAnswerBody } {
  if (mode === "new") return buildAnswer(decision, draft);
  const why = reason.trim();

  if (!why || why.length > 1000 || why.includes("\0"))
    return fail("reason", "Give a reason of up to 1,000 characters.");

  if (mode === "reopen")
    return {
      ok: true,
      body: { status: "proposed", version: decision.version, reason: why },
    };

  // Approval votes belong on the proposal route under the current reviewer rule.
  if (approvalOf(decision))
    return fail("action", "Reopen the approval for review.");
  const answer = buildAnswer(decision, draft);

  if (!answer.ok) return answer;
  const { status } = answer.body;

  if (status === "withdrawn") return fail("action", "Choose an answer.");

  return {
    ok: true,
    body: { ...answer.body, status, version: decision.version, reason: why },
  };
}

/**
 * The API's `detail` for a 400 about the notes. It sends answer problems
 * as a detail only, never as field errors (see the API's
 * decision-choices); "invalid fields" is its schema check, which only the
 * notes' 2,000-character limit can fail.
 */
const notesDetails = new Set([
  notesRequired,
  notesNotTaken,
  "Describe the requested changes.",
  "Send approval feedback with Request changes.",
  "Revision notes belong to an approval changes request.",
  "The request contains invalid fields.",
]);

/** Its `detail` for a 400 about the option. */
const optionDetails = new Set([
  "Choose an option to accept this proposal.",
  "The selected option is not on this proposal.",
]);

/** Where a 400 from the status route belongs, from the API's detail. */
export function answerProblem(error: ApiError): AnswerProblem {
  const detail = error.problem?.detail ?? "";

  if (detail === "Give one alternative answer on a choice-based decision.")
    return { field: "custom", message: detail };

  if (notesDetails.has(detail)) return { field: "notes", message: detail };

  if (optionDetails.has(detail)) return { field: "option", message: detail };

  return { field: "action", message: writeProblem(error, "decision") };
}

/** The heading that replaces the form after the person's own answer. */
export function outcomeHeading(decision: DecisionDetail) {
  if (decision.status === "proposed") return "Your vote was recorded";

  if (decision.selectedOptionId === requestChanges)
    return "You asked for changes";

  const approval = approvalOf(decision);

  if (approval && decision.status === "accepted") {
    const reference = approval.target.documentReference;
    const revision = `revision ${String(approval.target.documentRevision)}`;

    return reference
      ? `You signed off ${reference} ${revision}`
      : `You signed off ${revision}`;
  }

  if (decision.status === "accepted") {
    const option = optionById(decision, decision.selectedOptionId ?? null);

    return option
      ? `You answered: ${option.label}`
      : "You accepted this decision";
  }

  if (decision.status === "rejected") return "You rejected this decision";

  if (decision.status === "withdrawn") return "Proposal withdrawn";

  return "Your answer was saved";
}

/** Text that is not blank, trimmed; otherwise null. */
export function textOf(value: string | null | undefined) {
  const trimmed = value?.trim() ?? "";

  return trimmed === "" ? null : trimmed;
}

/** The revision notes of an approval sent back for changes. */
export function revisionNotesOf(decision: WithChoices) {
  return textOf(approvalOf(decision)?.target.revisionNotes);
}
