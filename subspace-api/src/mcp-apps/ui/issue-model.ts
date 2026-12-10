/** Wording for issue tiles and rows. British spelling, sentence case. */
import { rankLabel, type Tone } from "./decision-model";
import type { ApprovalItem, Issue, Person, PullRequestSummary } from "./types";
import { excerpt, humanise, joinParts, plural, truncate } from "./text";

/** Priority values: 0 none, 1 urgent … 4 low. */
export const priorityLabels = ["No priority", "Urgent", "High", "Medium", "Low"] as const;

export function priorityLabel(priority: number | null | undefined): string {
  return (
    (priority !== null && priority !== undefined && priorityLabels[priority]) || priorityLabels[0]
  );
}

const stateTypeLabels: Record<string, string> = {
  triage: "Triage",
  backlog: "Backlog",
  unstarted: "Todo",
  started: "In progress",
  completed: "Done",
  canceled: "Cancelled",
  duplicate: "Duplicate",
};

export function stateLabel(issue: Pick<Issue, "state">): string {
  const state = issue.state;
  if (!state) return "";
  return state.name || stateTypeLabels[state.type] || humanise(state.type);
}

export function stateTone(type: string | undefined): Tone {
  if (type === "started") return "info";
  if (type === "completed") return "success";
  return "neutral";
}

/** "Mira", or for an agent "Orion · Captain · Claude Opus 5.5". */
export function personLabel(person: Person | null | undefined): string | null {
  if (!person) return null;
  const name = person.isFormerMember ? `${person.displayName} (former member)` : person.displayName;
  if (person.kind !== "agent" || !person.agent) return name;
  return joinParts([name, rankLabel(person.agent.rank), person.agent.model ?? null]);
}

export function assigneeLabel(issue: Pick<Issue, "assignee">): string {
  return personLabel(issue.assignee) ?? "Unassigned";
}

export function crewLabel(issue: Pick<Issue, "relayedCrew">): string | null {
  const crew = issue.relayedCrew;
  return crew ? joinParts([crew.name, crew.model]) : null;
}

export function cycleLabel(issue: Pick<Issue, "cycle">): string | null {
  const cycle = issue.cycle;
  if (!cycle) return null;
  return joinParts([`Cycle ${cycle.number}`, cycle.state === "current" ? "current" : null]);
}

export function estimateLabel(issue: Pick<Issue, "estimate">): string | null {
  const estimate = issue.estimate;
  if (estimate === null || estimate === undefined || !Number.isFinite(estimate)) return null;
  return plural(estimate, "point");
}

/** "2 pull requests · 1 open · 1 merged · Checks passing". */
export function pullRequestLabel(summary: PullRequestSummary | null | undefined): string | null {
  if (!summary || summary.total <= 0) return null;
  return joinParts([
    plural(summary.total, "pull request"),
    summary.open ? `${summary.open} open` : null,
    summary.merged ? `${summary.merged} merged` : null,
    summary.closed ? `${summary.closed} closed` : null,
    summary.checksState ? `Checks ${humanise(summary.checksState).toLowerCase()}` : null,
  ]);
}

const approvalStatusLabels: Record<string, string> = {
  missing: "Not requested",
  proposed: "Awaiting review",
  approved: "Approved",
  changesRequested: "Changes requested",
};

export function approvalItemLabel(item: ApprovalItem): string {
  const subject = item.documentReference ?? item.title ?? humanise(item.documentType ?? "document");
  return joinParts([
    item.revision ? `${subject} revision ${item.revision}` : subject,
    approvalStatusLabels[item.status] ?? humanise(item.status),
  ]);
}

/** The review status rows: one per required approval. */
export function reviewLabels(issue: Pick<Issue, "humanApproval">): string[] {
  const approval = issue.humanApproval;
  if (!approval || !Array.isArray(approval.items) || !approval.items.length) return [];
  return approval.items.map(approvalItemLabel);
}

export function reviewTone(issue: Pick<Issue, "humanApproval">): Tone {
  const approval = issue.humanApproval;
  if (!approval?.items?.length) return "neutral";
  if (approval.allMet) return "success";
  return approval.items.some((item) => item.status === "changesRequested") ? "warning" : "neutral";
}

/** The one-line summary, or the start of the description. */
export function issueSummary(issue: Pick<Issue, "summary" | "description">, max = 200): string {
  if (issue.summary?.trim()) return truncate(issue.summary, max);
  return excerpt(issue.description, max);
}

export function progressLabel(issue: Pick<Issue, "type" | "progress">): string | null {
  if (issue.type !== "tracker" || !issue.progress || issue.progress.total <= 0) return null;
  return `${issue.progress.done} of ${plural(issue.progress.total, "issue")} done`;
}

/** The prompt "Ask about this" puts in the chat; the person still sends it. */
export function askPrompt(issue: Pick<Issue, "identifier" | "title">): string {
  return `Tell me about ${issue.identifier} (${issue.title}): where it stands and what should happen next.`;
}
