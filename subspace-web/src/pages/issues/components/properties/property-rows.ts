/** Which rows the Properties panel shows for an issue, in order, and their labels. */
import { properties } from "@/integrations/issues/properties.ts";

import type { PropertyField } from "@/integrations/issues/properties.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

/** Rows the API keeps itself: never edited here. */
export type RecordRow =
  | "project"
  | "cycle"
  | "created"
  | "started"
  | "completed"
  | "cancelled"
  | "archived"
  | "updated";

export type RowId = PropertyField | RecordRow;

const recordLabels: Readonly<Record<RecordRow, string>> = {
  project: "Project",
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
 * or editable, and the cycle and dates only when the issue has them.
 */
export function rowsFor(
  issue: IssueDetail,
  editable: ReadonlySet<PropertyField>,
): RowId[] {
  const rows: (RowId | false)[] = [
    "state",
    "priority",
    "owner",
    "assignee",
    issue.type === "issue" && "readyForAgents",
    "labels",
    "dueDate",
    "project",
    "milestone",
    "parent",
    "type",
    (issue.estimate !== null || editable.has("estimate")) && "estimate",
    issue.cycle !== null && "cycle",
    "created",
    issue.startedAt !== null && "started",
    issue.completedAt !== null && "completed",
    issue.canceledAt !== null && "cancelled",
    issue.archivedAt !== null && "archived",
    "updated",
  ];

  return rows.filter((row) => row !== false);
}
