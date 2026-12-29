/** What the dataset tests ask of the sample decisions. */
import { decisions } from "@/mocks/fixtures/decisions.ts";
import { everyone } from "@/mocks/fixtures/people.ts";

import type { FixtureDecision } from "@/mocks/fixtures/decision-seeds.ts";

/** A decision by its key. */
export function decisionOf(identifier: string) {
  const found = decisions.find((item) => item.identifier === identifier);

  if (!found) throw new Error(`No decision ${identifier}`);

  return found;
}

/** The decisions that wait for an answer and link an issue. */
export function openDecisionsOn(key: string) {
  return decisions.filter(
    ({ status, links }) =>
      status === "proposed" &&
      links.some(({ identifier }) => identifier === key),
  );
}

/** The decisions answered in a chat, with the kind of chat and of question. */
export const chatAnswers = decisions.flatMap(({ chatAnswerSource, choices }) =>
  chatAnswerSource
    ? [
        {
          chat: chatAnswerSource.kind,
          approval: Boolean(
            choices?.documentApproval ?? choices?.designApproval,
          ),
        },
      ]
    : [],
);

/**
 * The approvals whose votes do not fit their rule: a vote by someone who is
 * not an approver, or an outcome that the votes do not carry.
 */
export function wrongVotes() {
  return decisions.flatMap(({ identifier, approvalProgress: rule, status }) => {
    if (!rule) return [];

    const invited = rule.approvedBy.every((id) => rule.approvers.includes(id));

    const enough =
      rule.mode === "all"
        ? rule.approvers.every((id) => rule.approvedBy.includes(id))
        : rule.approvedBy.length > 0;

    const approved = status === "accepted" || status === "superseded";

    return invited && enough === approved ? [] : [identifier];
  });
}

const agentIds = new Set(
  everyone.filter(({ kind }) => kind === "agent").map(({ id }) => id),
);

/**
 * Who the API lets answer a decision, or null when anyone who contributes may.
 * An approval waits for its approvers. Any other question that an agent asks
 * about an issue is assigned to the owner of that issue, and to nobody else.
 */
function answerersOf(decision: FixtureDecision): readonly string[] | null {
  const { approvalProgress, choices, links, requiredApproverId } = decision;

  if (approvalProgress) return approvalProgress.approvers;

  if (requiredApproverId !== null) return [requiredApproverId];

  const primary =
    links.find(({ id }) => id === decision.primaryIssueId) ??
    (links.length === 1 ? links[0] : undefined);

  const approval = choices?.designApproval ?? choices?.documentApproval;

  if (!agentIds.has(decision.recordedById) || !primary || approval) return null;

  return decision.assigneeId !== null && decision.assigneeId === primary.ownerId
    ? [decision.assigneeId]
    : [];
}

/** The decisions answered by someone whose answer the API would refuse. */
export function refusedAnswers() {
  return decisions.flatMap((decision) => {
    const { answeredById, identifier, status } = decision;
    const allowed = answerersOf(decision);

    return answeredById === null ||
      status === "withdrawn" ||
      allowed === null ||
      allowed.includes(answeredById)
      ? []
      : [identifier];
  });
}

/** The decisions with a chosen answer that still name the agent as the maker. */
export function answersKeptByAgents() {
  return decisions.flatMap((decision) => {
    const chosen = decision.selectedOptionId ?? decision.customAnswer ?? null;

    return chosen !== null && decision.madeByType === "agent"
      ? [decision.identifier]
      : [];
  });
}
