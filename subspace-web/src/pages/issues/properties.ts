/**
 * The Properties panel's editable properties: what each one's value is
 * while it is edited (its draft), and the fields a `PATCH /issues/{ref}`
 * sends for a changed draft. Project, cycle and the recorded dates are read
 * only: the API keeps those itself.
 */
import { priorityOf, usesEstimates } from "./choices.ts";

import type {
  EstimateScale,
  IssueChange,
  IssueDetail,
} from "@/integrations/issues/types.ts";

export type PropertyField =
  | "state"
  | "priority"
  | "owner"
  | "assignee"
  | "readyForAgents"
  | "labels"
  | "dueDate"
  | "milestone"
  | "parent"
  | "type"
  | "estimate";

/** How a property is edited. */
export type PropertyControl = "select" | "labels" | "date" | "switch";

/**
 * A draft: an id, number or date as text ("" for none), Ready for agents'
 * flag, or the sorted label ids.
 */
export type Draft = string | boolean | readonly string[];

interface Property {
  readonly label: string;
  readonly control: PropertyControl;
  /** A change with side effects the person must confirm before submission. */
  readonly confirm?: (draft: Draft, issue: IssueDetail) => boolean;
  readonly read: (issue: IssueDetail) => Draft;
  readonly write: (draft: Draft, issue: IssueDetail) => IssueChange;
}

function text(draft: Draft) {
  return typeof draft === "string" ? draft : "";
}

function orNull(draft: Draft) {
  const value = text(draft);

  return value === "" ? null : value;
}

export const properties: Readonly<Record<PropertyField, Property>> = {
  state: {
    label: "State",
    control: "select",
    read: (issue) => issue.state.id,
    write: (draft) => ({ stateId: text(draft) }),
  },
  priority: {
    label: "Priority",
    control: "select",
    read: (issue) => String(issue.priority),
    write: (draft) => ({ priority: priorityOf(text(draft)) }),
  },
  owner: {
    label: "Owner",
    control: "select",
    read: (issue) => issue.owner?.userId ?? "",
    write: (draft) => ({ ownerId: orNull(draft) }),
  },
  assignee: {
    label: "Assignee",
    control: "select",
    read: (issue) => issue.assignee?.userId ?? "",
    write: (draft) => ({ assigneeId: orNull(draft) }),
  },
  readyForAgents: {
    label: "Ready for agents",
    control: "switch",
    read: (issue) => issue.readyForAgents,
    write: (draft) => ({ readyForAgents: draft === true }),
  },
  labels: {
    label: "Labels",
    control: "labels",
    read: (issue) => issue.labels.map((label) => label.id).toSorted(),
    write: (draft) => ({
      labelIds: typeof draft === "object" ? [...draft] : [],
    }),
  },
  dueDate: {
    label: "Due date",
    control: "date",
    read: (issue) => issue.dueDate ?? "",
    write: (draft) => ({ dueDate: orNull(draft) }),
  },
  milestone: {
    label: "Milestone",
    control: "select",
    read: (issue) => issue.milestoneId ?? "",
    write: (draft) => ({ milestoneId: orNull(draft) }),
  },
  parent: {
    label: "Parent",
    control: "select",
    read: (issue) => issue.parentId ?? "",
    write: (draft) => ({ parentId: orNull(draft) }),
  },
  type: {
    label: "Type",
    control: "select",
    read: (issue) => issue.type,
    confirm: (draft, issue) =>
      draft === "tracker" &&
      (issue.parentId !== null || issue.estimate !== null),
    // A tracker can't be a sub-issue or have an estimate, so it leaves
    // its parent and drops its estimate.
    write: (draft, issue) => {
      if (draft !== "tracker") return { type: "issue" };

      const change: IssueChange = { type: "tracker" };

      if (issue.parentId !== null) change.parentId = null;

      if (issue.estimate !== null) change.estimate = null;

      return change;
    },
  },
  estimate: {
    label: "Estimate",
    control: "select",
    read: (issue) => (issue.estimate === null ? "" : String(issue.estimate)),
    write: (draft) => {
      const value = text(draft);

      return { estimate: value === "" ? null : Number(value) };
    },
  },
};

/** The property's value on the issue, as a draft. */
export function draftOf(field: PropertyField, issue: IssueDetail) {
  return properties[field].read(issue);
}

/** Whether two drafts hold the same value. */
export function sameDraft(a: Draft, b: Draft) {
  if (Array.isArray(a) && Array.isArray(b))
    return (
      a.length === b.length && a.every((value, index) => value === b[index])
    );

  return a === b;
}

/** The fields to send for a draft, or null when the issue already has it. */
export function changeFor(
  field: PropertyField,
  draft: Draft,
  issue: IssueDetail,
): IssueChange | null {
  return sameDraft(draft, draftOf(field, issue))
    ? null
    : properties[field].write(draft, issue);
}

/**
 * What the person may edit: nothing without edit rights, and then the API's
 * rules: a tracker's state follows its sub-issues, a tracker has no parent
 * and is never offered to agents, and only projects with an estimate scale
 * take estimates, on issues.
 */
export function editableFields(
  issue: IssueDetail,
  scale: EstimateScale | null | undefined,
  canEdit: boolean,
): ReadonlySet<PropertyField> {
  if (!canEdit) return new Set();

  const fields = new Set<PropertyField>([
    "priority",
    "owner",
    "assignee",
    "labels",
    "dueDate",
    "milestone",
    "type",
  ]);

  if (issue.type === "issue") {
    fields.add("state");
    fields.add("readyForAgents");
    fields.add("parent");

    if (usesEstimates(scale)) fields.add("estimate");
  }

  return fields;
}
