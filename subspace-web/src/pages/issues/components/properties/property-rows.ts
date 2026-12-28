/** Which rows the Properties panel shows for an issue, in order, and their labels. */
import { priorityLabel } from "@/lib/format/statuses.ts";
import { properties } from "@/pages/issues/properties.ts";

import type { PropertyField } from "@/pages/issues/properties.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

/** Rows the API keeps itself: never edited here. */
export type RecordRow =
  | "project"
  | "evidence"
  | "cycle"
  | "created"
  | "started"
  | "completed"
  | "cancelled"
  | "archived"
  | "updated";

export type RowId = PropertyField | RecordRow;

export type Row =
  | { readonly id: Exclude<RowId, "evidence"> }
  | { readonly id: "evidence"; readonly count: number; readonly link: boolean };

const recordLabels: Readonly<Record<RecordRow, string>> = {
  project: "Project",
  evidence: "Evidence",
  cycle: "Cycle",
  created: "Created",
  started: "Started",
  completed: "Completed",
  cancelled: "Cancelled",
  archived: "Archived",
  updated: "Updated",
};

export function isPropertyField(row: RowId): row is PropertyField {
  return row in properties;
}

export function rowLabel(row: RowId) {
  return isPropertyField(row) ? properties[row].label : recordLabels[row];
}

/**
 * The rows for the issue: Ready for agents on issues only, Estimate when set
 * or editable, Evidence once counted, and the cycle and dates when set.
 */
export function rowsFor(
  issue: IssueDetail,
  editable: ReadonlySet<PropertyField>,
  evidenceCount: number | undefined,
  canEdit: boolean,
): Row[] {
  const rows: (Row | false)[] = [
    { id: "state" },
    { id: "priority" },
    { id: "owner" },
    { id: "assignee" },
    issue.type === "issue" && { id: "readyForAgents" },
    { id: "labels" },
    { id: "dueDate" },
    { id: "project" },
    { id: "milestone" },
    { id: "parent" },
    evidenceCount !== undefined && {
      id: "evidence",
      count: evidenceCount,
      link: canEdit || evidenceCount > 0,
    },
    { id: "type" },
    (issue.estimate !== null || editable.has("estimate")) && { id: "estimate" },
    issue.cycle !== null && { id: "cycle" },
    { id: "created" },
    issue.startedAt !== null && { id: "started" },
    issue.completedAt !== null && { id: "completed" },
    issue.canceledAt !== null && { id: "cancelled" },
    issue.archivedAt !== null && { id: "archived" },
    { id: "updated" },
  ];

  return rows.filter((row) => row !== false);
}

/** The panel in one line, while it is folded. */
export function summaryOf({ priority, assignee }: IssueDetail) {
  return `${priorityLabel(priority)} · ${assignee?.displayName ?? "Unassigned"}`;
}
