/**
 * Wording and tone for status values, shared by lozenges, icons and
 * filters. British spelling ("Cancelled") whatever the API spells.
 */

export type Tone = "neutral" | "info" | "success" | "warning" | "error";

export type StatusKind =
  | "project"
  | "health"
  | "decision"
  | "issue"
  | "milestone";

interface Status {
  readonly label: string;
  readonly tone: Tone;
}

const statuses: Readonly<Record<StatusKind, Readonly<Record<string, Status>>>> =
  {
    project: {
      backlog: { label: "Backlog", tone: "neutral" },
      planned: { label: "Planned", tone: "neutral" },
      started: { label: "Started", tone: "info" },
      paused: { label: "Paused", tone: "warning" },
      completed: { label: "Completed", tone: "success" },
      canceled: { label: "Cancelled", tone: "neutral" },
    },
    health: {
      onTrack: { label: "On track", tone: "success" },
      atRisk: { label: "At risk", tone: "warning" },
      offTrack: { label: "Off track", tone: "error" },
    },
    decision: {
      proposed: { label: "Proposed", tone: "warning" },
      accepted: { label: "Accepted", tone: "success" },
      rejected: { label: "Rejected", tone: "neutral" },
      superseded: { label: "Superseded", tone: "neutral" },
      withdrawn: { label: "Withdrawn", tone: "neutral" },
    },
    issue: {
      triage: { label: "Triage", tone: "neutral" },
      backlog: { label: "Backlog", tone: "neutral" },
      unstarted: { label: "Todo", tone: "neutral" },
      started: { label: "In progress", tone: "info" },
      completed: { label: "Done", tone: "success" },
      canceled: { label: "Cancelled", tone: "neutral" },
      duplicate: { label: "Duplicate", tone: "neutral" },
    },
    milestone: {
      unstarted: { label: "Not started", tone: "neutral" },
      next: { label: "Next", tone: "warning" },
      overdue: { label: "Overdue", tone: "error" },
      done: { label: "Done", tone: "success" },
    },
  };

/** "atRisk" → "At risk": a readable label for a value this app does not know. */
export function humanise(value: string) {
  const words = value
    .replaceAll(/[_-]+/gu, " ")
    .replaceAll(/(?<lower>[a-z\d])(?<upper>[A-Z])/gu, "$<lower> $<upper>")
    .trim()
    .toLocaleLowerCase("en-GB");

  return `${words.charAt(0).toLocaleUpperCase("en-GB")}${words.slice(1)}`;
}

/** The label and tone of a status value; unknown values are humanised and neutral. */
export function describeStatus(kind: StatusKind, value: string): Status {
  return statuses[kind][value] ?? { label: humanise(value), tone: "neutral" };
}

/** Issue state types, in workflow order. */
export type StateType =
  | "triage"
  | "backlog"
  | "unstarted"
  | "started"
  | "completed"
  | "canceled"
  | "duplicate";

/** The default name of an issue state type ("In progress"). */
export function stateTypeLabel(type: StateType) {
  return describeStatus("issue", type).label;
}

/** Priority values: 0 none, 1 urgent … 4 low. */
export const priorityLabels = [
  "No priority",
  "Urgent",
  "High",
  "Medium",
  "Low",
] as const;

export function priorityLabel(priority: number) {
  return priorityLabels[priority] ?? priorityLabels[0];
}
