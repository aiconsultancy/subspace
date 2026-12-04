/**
 * The New issue and Edit drawers' values: filling them, checking them and
 * turning them into the body the API takes.
 */
import type { ApiError } from "@/lib/api/errors.ts";
import type {
  CreateIssueBody,
  EditIssueBody,
  IssueDetail,
} from "@/integrations/issues/types.ts";

export interface EditorValues {
  readonly projectId: string;
  readonly title: string;
  readonly summary: string;
  readonly description: string;
  readonly type: "issue" | "tracker";
  /** A tracker's id, or "" for none. */
  readonly parentId: string;
  /** A workflow state's id, or "" for the project's default. */
  readonly stateId: string;
  /** "0" to "4". */
  readonly priority: string;
  /** A person's id, or "" for unassigned. */
  readonly assigneeId: string;
  readonly labelIds: readonly string[];
}

export type EditorField = keyof EditorValues;

export const maxSummary = 300;

/** The fields a server message can sit under, in form order. */
export const fieldOrder: readonly EditorField[] = [
  "projectId",
  "title",
  "summary",
  "description",
  "type",
  "parentId",
  "stateId",
  "assigneeId",
  "labelIds",
];

export function newValues(projectId: string): EditorValues {
  return {
    projectId,
    title: "",
    summary: "",
    description: "",
    type: "issue",
    parentId: "",
    stateId: "",
    priority: "0",
    assigneeId: "",
    labelIds: [],
  };
}

export function valuesOf(issue: IssueDetail): EditorValues {
  return {
    projectId: issue.projectId,
    title: issue.title,
    summary: issue.summary ?? "",
    description: issue.description ?? "",
    type: issue.type,
    parentId: issue.parentId ?? "",
    stateId: issue.state.id,
    priority: String(issue.priority),
    assigneeId: issue.assignee?.userId ?? "",
    labelIds: issue.labels.map((label) => label.id).toSorted(),
  };
}

/** Line breaks typed or pasted into the summary become spaces. */
export function oneLine(text: string) {
  return text.replaceAll(/\r?\n/gu, " ");
}

export type EditorErrors = Partial<Record<EditorField, string>>;

/**
 * Client checks before sending. On edit the summary is checked only when it
 * changed, so an issue without one can still be saved.
 */
export function validate(
  values: EditorValues,
  initial: EditorValues | null,
): EditorErrors {
  const errors: EditorErrors = {};

  if (initial === null && values.projectId === "")
    errors.projectId = "Choose a project.";

  if (values.title.trim() === "") errors.title = "Enter a title.";

  const summary = values.summary.trim();

  if (initial === null || values.summary !== initial.summary) {
    if (summary === "")
      errors.summary = "Enter a summary: the problem, then the change.";
    else if (summary.length > maxSummary)
      errors.summary = "Use 300 characters or fewer.";
  }

  return errors;
}

function orNull(value: string) {
  return value === "" ? null : value;
}

/** The body of `POST /issues`. `stateId` is the effective state (default filled in). */
export function createBody(
  values: EditorValues,
  stateId: string,
  assigneeId: string,
): CreateIssueBody {
  const tracker = values.type === "tracker";
  const description = values.description.trim();

  return {
    projectId: values.projectId,
    title: values.title.trim(),
    summary: values.summary.trim(),
    description: description === "" ? null : description,
    type: values.type,
    parentId: tracker ? null : orNull(values.parentId),
    stateId: tracker ? null : orNull(stateId),
    priority: Number(values.priority),
    assigneeId: orNull(assigneeId),
    labelIds: [...values.labelIds],
  };
}

function sameList(a: readonly string[], b: readonly string[]) {
  const sorted = b.toSorted();

  return (
    a.length === b.length && a.toSorted().every((id, i) => id === sorted[i])
  );
}

/** The changed fields as `PATCH /issues/{ref}` takes them, or null when nothing changed. */
export function editBody(
  values: EditorValues,
  initial: EditorValues,
  version: number,
): EditIssueBody | null {
  const body: EditIssueBody = { version };
  const tracker = values.type === "tracker";

  if (values.title.trim() !== initial.title) body.title = values.title.trim();

  if (values.summary !== initial.summary) body.summary = values.summary.trim();

  if (values.description !== initial.description)
    body.description = orNull(values.description.trim());

  if (values.type !== initial.type) body.type = values.type;

  const parentId = tracker ? "" : values.parentId;

  if (parentId !== initial.parentId) body.parentId = orNull(parentId);

  if (!tracker && values.stateId !== initial.stateId)
    body.stateId = values.stateId;

  if (values.priority !== initial.priority)
    body.priority = Number(values.priority);

  if (values.assigneeId !== initial.assigneeId)
    body.assigneeId = orNull(values.assigneeId);

  if (!sameList(values.labelIds, initial.labelIds))
    body.labelIds = [...values.labelIds];

  return Object.keys(body).length === 1 ? null : body;
}

const everyField: readonly EditorField[] = [...fieldOrder, "priority"];

/** The fields' names as the drawer labels them. */
export const fieldLabels: Readonly<Record<EditorField, string>> = {
  projectId: "Project",
  title: "Title",
  summary: "Summary",
  description: "Description",
  type: "Type",
  parentId: "Tracker",
  stateId: "State",
  priority: "Priority",
  assigneeId: "Assignee",
  labelIds: "Labels",
};

function differs(a: EditorValues, b: EditorValues, field: EditorField) {
  const value = a[field];
  const other = b[field];

  return Array.isArray(value) && Array.isArray(other)
    ? !sameList(value, other)
    : value !== other;
}

/** True when any value differs from where the drawer started. */
export function isChanged(values: EditorValues, initial: EditorValues) {
  return everyField.some((field) => differs(values, initial, field));
}

/**
 * An edit moved onto a newer version of the issue: the fields the person
 * changed keep their values, every other field takes the newer one.
 * `both` lists the fields the other person changed too, differently.
 */
export function rebase(
  values: EditorValues,
  start: EditorValues,
  theirs: EditorValues,
) {
  const mine = everyField.filter((field) => differs(values, start, field));

  const merged: EditorValues = {
    ...theirs,
    ...Object.fromEntries(mine.map((field) => [field, values[field]])),
  };

  const both = mine.filter(
    (field) => differs(theirs, start, field) && differs(values, theirs, field),
  );

  return { values: merged, both };
}

/** A 422's messages: under their fields, and the rest for the callout's list. */
export function serverErrors(error: ApiError) {
  const fields: EditorErrors = {};
  const others: string[] = [];

  for (const [field, messages] of Object.entries(error.fieldErrors)) {
    const text = messages.join(" ");
    const known = fieldOrder.find((name) => name === field);

    if (known === undefined) others.push(text);
    else fields[known] = text;
  }

  return { fields, others };
}

/** The first field, in form order, that has an error. */
export function firstError(errors: EditorErrors) {
  return fieldOrder.find((field) => errors[field] !== undefined) ?? null;
}
