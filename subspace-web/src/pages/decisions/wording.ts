/** Small pieces of wording the decisions pages share. */
import type {
  Decision,
  DecisionMember,
} from "@/integrations/decisions/types.ts";

/** "Proposed by Ada Kim", "Proposed by Perseus (agent)" or "Proposed by Unknown". */
export function proposerOf(decision: Decision) {
  if (decision.madeByType === "agent") {
    const name = decision.madeByAgentName ?? decision.madeBy?.displayName;

    return name === undefined
      ? "Proposed by Unknown"
      : `Proposed by ${name} (agent)`;
  }

  return `Proposed by ${decision.madeBy?.displayName ?? "Unknown"}`;
}

/** "1 linked issue", "3 linked issues". */
export function linkedCount(count: number) {
  return count === 1 ? "1 linked issue" : `${String(count)} linked issues`;
}

function responderName(person: DecisionMember) {
  return person.available
    ? person.displayName
    : `${person.displayName} (unavailable)`;
}

/** Describe who the proposal is for without implying that the reader can answer. */
export function responderOf(decision: Decision) {
  if (decision.status !== "proposed") return null;

  const reviewers = decision.requiredApprovers;

  if (reviewers?.length) {
    const names = reviewers.map((person) => responderName(person)).join(", ");

    if (reviewers.length === 1) return `Approver · ${names}`;

    if (decision.approvalProgress?.mode === "all")
      return `All must approve · ${names}`;

    if (decision.approvalProgress?.mode === "any")
      return `Any can approve · ${names}`;

    return `Approvers · ${names}`;
  }

  if (decision.requiredApprover)
    return `Approver · ${responderName(decision.requiredApprover)}`;

  if (decision.approvalProgress) return "Approvers unavailable";

  if (decision.assignee)
    return `Assigned to ${responderName(decision.assignee)}`;

  if (decision.assigneeId) return "Assignee unavailable";

  return "Open to eligible people";
}
