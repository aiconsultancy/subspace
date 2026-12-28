/**
 * What a decision card says and which answers it offers, following the wording of the Slack
 * decision panel and the Teams design approval card. The API decides; these rules only choose
 * what to show and what to send, and the server checks every answer again.
 */
import { type AnswerArguments, answerChannelLabels } from "../contract";
import {
  approveDesign,
  approveDocument,
  isAnswerChannel,
  notesLimit,
  requestDesignChanges,
} from "../../decision-constants";
import type { ApprovalTarget, Decision, DecisionOption, IssueReference } from "./types";
import { type Clock, excerpt, formatTime, humanise, joinParts, truncate } from "./text";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

export const notesRequiredMessage = "Enter the changes you want before sending.";
export const notesTooLongMessage = `Keep the notes to ${notesLimit.toLocaleString("en-GB")} characters.`;

export type Approval = {
  kind: "design" | "document";
  target: ApprovalTarget;
  approveId: string;
};

export function approvalOf(decision: Pick<Decision, "choices">): Approval | null {
  const choices = decision.choices;
  if (choices?.designApproval)
    return { kind: "design", target: choices.designApproval, approveId: approveDesign };
  if (choices?.documentApproval)
    return { kind: "document", target: choices.documentApproval, approveId: approveDocument };
  return null;
}

export type AnswerKind = "plain" | "choices" | "approval";

export function answerKind(decision: Pick<Decision, "choices">): AnswerKind {
  if (approvalOf(decision)) return "approval";
  return (decision.choices?.options.length ?? 0) > 0 ? "choices" : "plain";
}

/** Answers show only for a proposal the API says this person may answer. */
export function mayAnswer(decision: Pick<Decision, "status" | "canAnswer">): boolean {
  return decision.status === "proposed" && decision.canAnswer === true;
}

export function optionById(decision: Pick<Decision, "choices">, id: string | null | undefined) {
  if (!id) return null;
  return decision.choices?.options.find((option) => option.id === id) ?? null;
}

export function isRecommended(decision: Pick<Decision, "choices">, option: DecisionOption) {
  return decision.choices?.recommendedOptionId === option.id;
}

export type NotesRule = "required" | "optional" | null;

export type AnswerAction = {
  /** Stable for focus and tests: `option:<id>`, `reject` or `accept`. */
  key: string;
  label: string;
  primary: boolean;
  status: "accepted" | "rejected";
  optionId: string | null;
  /** A required rule opens the notes field before the answer can be sent. */
  notes: NotesRule;
  /** The answer field the notes are sent as: the requested changes, or a comment. */
  notesField: "answerNotes" | "revisionNotes";
  /** The notes field's label and the send button's label when it opens. */
  notesLabel: string;
  sendLabel: string;
};

function chatWindowOpen(decision: Pick<Decision, "chatExpiresAt">, now: Date) {
  if (!decision.chatExpiresAt) return false;
  const ends = new Date(decision.chatExpiresAt);
  return !Number.isNaN(ends.valueOf()) && ends > now;
}

/** The answer buttons, in order, for a proposal this person may answer; otherwise none. */
export function decisionActions(decision: Decision): AnswerAction[] {
  if (!mayAnswer(decision)) return [];
  const approval = approvalOf(decision);
  if (approval)
    return [
      {
        key: `option:${approval.approveId}`,
        label: "Approve",
        primary: true,
        status: "accepted",
        optionId: approval.approveId,
        notes: null,
        notesField: "answerNotes",
        notesLabel: "",
        sendLabel: "Approve",
      },
      {
        key: `option:${requestDesignChanges}`,
        label: "Request changes",
        primary: false,
        status: "rejected",
        optionId: requestDesignChanges,
        notes: "required",
        notesField: "revisionNotes",
        notesLabel: "What should change?",
        sendLabel: "Send changes",
      },
    ];
  const options = decision.choices?.options ?? [];
  if (!options.length)
    return [
      {
        key: "accept",
        label: "Accept",
        primary: true,
        status: "accepted",
        optionId: null,
        notes: null,
        notesField: "answerNotes",
        notesLabel: "",
        sendLabel: "Accept",
      },
      rejectAction,
    ];
  const recommended = options.find((option) => isRecommended(decision, option));
  const ordered = recommended
    ? [recommended, ...options.filter((option) => option !== recommended)]
    : options;
  return [
    ...ordered.map((option): AnswerAction => {
      const number = options.indexOf(option) + 1;
      const label = option === recommended ? "Approve recommendation" : `Choose option ${number}`;
      const required = option.notes === "required";
      return {
        key: `option:${option.id}`,
        label,
        primary: option === recommended,
        status: "accepted",
        optionId: option.id,
        notes: required ? "required" : null,
        notesField: "answerNotes",
        notesLabel: required ? `Notes for option ${number} (required)` : "",
        sendLabel: required ? `Send option ${number}` : label,
      };
    }),
    rejectAction,
  ];
}

const rejectAction: AnswerAction = {
  key: "reject",
  label: "Reject",
  primary: false,
  status: "rejected",
  optionId: null,
  notes: null,
  notesField: "answerNotes",
  notesLabel: "",
  sendLabel: "Reject",
};

/** An inline message for the notes field, or null when the notes can be sent. */
export function validateNotes(notes: string, rule: NotesRule): string | null {
  if (notes.length > notesLimit || notes.includes("\0")) return notesTooLongMessage;
  if (rule === "required" && notes.trim() === "") return notesRequiredMessage;
  return null;
}

/**
 * The `subspace_answer_decision` arguments for an answer, with its notes in their field. An answer
 * to an approval under a reviewer rule names the rule the card shows, so the server refuses it as
 * stale if the rule has changed since.
 */
export function answerArguments(
  decision: Decision,
  action: AnswerAction,
  notes = "",
): AnswerArguments {
  const trimmed = notes.trim();
  const rule = approvalOf(decision) ? decision.approvalProgress?.ruleVersion : undefined;
  return {
    decisionId: decision.id,
    version: decision.version,
    ...(rule ? { approvalRuleVersion: rule } : {}),
    status: action.status,
    ...(action.optionId ? { selectedOptionId: action.optionId } : {}),
    ...(action.notes && trimmed ? { [action.notesField]: trimmed } : {}),
  };
}

export function pendingReviewers(decision: Decision) {
  const members = decision.requiredApprovers;
  if (!members?.length)
    return decision.requiredApprover?.displayName ?? decision.assignee?.displayName;
  const approved = new Set(decision.approvalProgress?.approvedBy);
  const names = members
    .filter((member) => !member.userId || !approved.has(member.userId))
    .map((member) => member.displayName);
  return new Intl.ListFormat("en", {
    type: decision.approvalProgress?.mode === "any" ? "disjunction" : "conjunction",
  }).format(names);
}

export type StatusLine = { text: string; tone: Tone };

/** The card's status line: what happened, or what the reader can do now. */
export function statusLine(decision: Decision, clock: Clock): StatusLine {
  const approval = approvalOf(decision);
  switch (decision.status) {
    case "proposed": {
      if (!mayAnswer(decision)) {
        const waiting = pendingReviewers(decision);
        return {
          text: joinParts(["Proposed", waiting ? `Waiting for ${waiting}` : null]),
          tone: "warning",
        };
      }
      const kind = answerKind(decision);
      const prompt =
        kind === "approval"
          ? "Approve or request changes"
          : kind === "choices"
            ? "Choose an option"
            : "Accept or reject this proposal";
      const window = chatWindowOpen(decision, clock.now)
        ? `Chat window open until ${formatTime(decision.chatExpiresAt, clock)}`
        : null;
      return { text: joinParts([prompt, window]), tone: "warning" };
    }
    case "accepted": {
      if (approval) return { text: "Approved", tone: "success" };
      const option = optionById(decision, decision.selectedOptionId);
      return { text: joinParts(["Accepted", option?.label]), tone: "success" };
    }
    case "rejected":
      return approval && decision.selectedOptionId === requestDesignChanges
        ? { text: "Changes requested", tone: "warning" }
        : { text: "Rejected", tone: "neutral" };
    case "superseded":
      return {
        text: joinParts([
          "Superseded",
          decision.supersededBy ? `by ${decision.supersededBy.identifier}` : null,
        ]),
        tone: "neutral",
      };
    case "withdrawn":
      return { text: "Withdrawn", tone: "neutral" };
    default:
      return { text: humanise(decision.status), tone: "neutral" };
  }
}

/** The day the decision was made, as a timestamp or a calendar date. Null for a proposal still open or withdrawn. */
export function decidedAt(decision: Pick<Decision, "status" | "answeredAt" | "decidedOn">) {
  return ["proposed", "withdrawn"].includes(decision.status)
    ? null
    : (decision.answeredAt ?? decision.decidedOn);
}

/** Short status for list rows. */
export function statusLabel(decision: Pick<Decision, "status" | "choices" | "selectedOptionId">) {
  const approval = approvalOf(decision);
  if (decision.status === "accepted" && approval) return "Approved";
  if (
    decision.status === "rejected" &&
    approval &&
    decision.selectedOptionId === requestDesignChanges
  )
    return "Changes requested";
  return humanise(decision.status);
}

export function statusTone(status: string): Tone {
  if (status === "proposed") return "warning";
  if (status === "accepted") return "success";
  return "neutral";
}

export function rankLabel(rank: string | null | undefined): string | null {
  if (!rank) return null;
  return rank === "rearAdmiral" ? "Rear admiral" : humanise(rank);
}

/** "Ouzel · Captain · Claude Opus 5.5" for an agent, the person's name otherwise. */
export function recordedBy(decision: Decision): string | null {
  if (decision.madeByAgentName)
    return joinParts([
      decision.madeByAgentName,
      rankLabel(decision.madeByAgentRank),
      decision.madeByAgentModel,
    ]);
  return decision.madeBy?.displayName ?? decision.recordedBy?.displayName ?? null;
}

/** The decision's primary issue, or its first linked issue. */
export function linkedIssue(decision: Decision): IssueReference | null {
  const items = decision.issues?.items ?? [];
  const approval = approvalOf(decision);
  return (
    items.find((issue) => issue.id && issue.id === approval?.target.issueId) ??
    items.find((issue) => issue.id && issue.id === decision.primaryIssueId) ??
    items[0] ??
    null
  );
}

/** A short plain-text excerpt of why the decision is needed. */
export function contextExcerpt(decision: Decision, max = 320): string {
  for (const text of [decision.why, decision.context, decision.decision]) {
    const value = excerpt(text, max);
    if (value) return value;
  }
  return "";
}

export type Heading = { title: string; subline: string | null };

/** "<identifier> · <title>", or for an approval "Review <issue> design" with its revision. */
export function decisionHeading(decision: Decision): Heading {
  const approval = approvalOf(decision);
  if (!approval) return { title: `${decision.identifier} · ${decision.title}`, subline: null };
  const issue = linkedIssue(decision);
  const subject = approval.kind === "design" ? "design" : "document";
  const document =
    approval.target.documentReference ?? (approval.kind === "design" ? "Design" : "Document");
  return {
    title: issue ? `Review ${issue.identifier} ${subject}` : `Review the ${subject}`,
    subline: `${document} revision ${approval.target.documentRevision} · Decision ${decision.identifier} v${decision.version}`,
  };
}

/**
 * Notes that explain the outcome: the changes requested on an approval, or why the decision was
 * withdrawn. The person's comment on an answer is private, and MCP results leave it out.
 */
export function outcomeNotes(decision: Decision): { label: string; text: string } | null {
  const approval = approvalOf(decision);
  const changes = approval?.target.revisionNotes?.trim();
  if (decision.status === "rejected" && changes)
    return { label: "Requested changes", text: changes };
  if (decision.status === "withdrawn" && decision.withdrawalReason?.trim())
    return { label: "Reason", text: decision.withdrawalReason.trim() };
  return null;
}

const channelLabel = (channel: string) =>
  isAnswerChannel(channel) ? answerChannelLabels[channel] : humanise(channel);

/**
 * "Answered in Slack by Jonah". The server cannot tell a card answer from a model's call to the
 * card's tool, so that answer reads as the host reported it.
 */
function channelLine(channel: string, who: string | null) {
  const by = who ? ` by ${who}` : "";
  return channel === "mcpApp"
    ? `Answered with ${channelLabel(channel)}${by}, as reported by the host`
    : `Answered in ${channelLabel(channel)}${by}`;
}

/**
 * "Answered through Claude Opus 5.5 for George". MCP results leave out the evidence that can quote
 * the person, so the line names only the channel, the agent's model and who answered.
 */
export function provenance(decision: Decision): string | null {
  const record = decision.answerProvenance;
  if (!record || typeof record !== "object") return null;
  // Answering a proposal with options makes the person who answered its decision maker.
  const who = decision.selectedOptionId ? decision.madeBy?.displayName?.trim() || null : null;
  const model = record.agentModel?.trim() || null;
  if (model) return `Answered through ${model}${who ? ` for ${who}` : ""}`;
  if (record.channel) return channelLine(record.channel, who);
  return who ? `Answered by ${who}` : null;
}

/** One line for the model's context after an answer, such as "D-00042-EXA accepted: Postgres". */
export function modelContextLine(decision: Decision): string | null {
  const id = decision.identifier;
  const approval = approvalOf(decision);
  if (decision.status === "accepted") {
    if (approval)
      return `${id} approved: ${approval.target.documentReference ?? decision.title} revision ${approval.target.documentRevision}`;
    const option = optionById(decision, decision.selectedOptionId);
    return `${id} accepted: ${option?.label ?? decision.title}`;
  }
  if (decision.status === "rejected") {
    if (approval && decision.selectedOptionId === requestDesignChanges) {
      const notes = approval.target.revisionNotes?.trim();
      return notes
        ? `${id} changes requested: ${truncate(notes.replace(/\s+/gu, " "), 160)}`
        : `${id} changes requested`;
    }
    return `${id} rejected: ${decision.title}`;
  }
  return null;
}

/** Options as numbered for the card, with the recommendation and the chosen option marked. */
export function numberedOptions(decision: Decision) {
  const approval = approvalOf(decision);
  if (approval) return [];
  return (decision.choices?.options ?? []).map((option, index) => ({
    number: index + 1,
    option,
    recommended: isRecommended(decision, option),
    selected: decision.status === "accepted" && decision.selectedOptionId === option.id,
  }));
}
