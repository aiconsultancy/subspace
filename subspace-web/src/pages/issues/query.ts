/**
 * What an issue list asks the API for: the views of a project's issues, the
 * toolbar's filters, and the queries of My issues' tabs.
 */
import type { IssueQuery, IssueType } from "@/integrations/issues/types.ts";
import type { MyIssuesTab } from "./my-issues-tabs.ts";
import type { StateType } from "@/lib/format/statuses.ts";

/** A project's views: Active, Backlog, Done and All. */
export type IssueView = "active" | "backlog" | "done" | "all";

export interface ViewChoice {
  readonly id: IssueView;
  readonly label: string;
  /** The empty state's text when nothing is filtered. */
  readonly empty: string;
}

export const issueViews: readonly ViewChoice[] = [
  { id: "active", label: "Active", empty: "No active issues." },
  { id: "backlog", label: "Backlog", empty: "No issues in the backlog." },
  { id: "done", label: "Done", empty: "No completed issues." },
  { id: "all", label: "All", empty: "No issues in this project yet." },
];

/** The state types each view asks for; none means every state. */
export const viewStateTypes: Readonly<Record<IssueView, readonly StateType[]>> =
  {
    active: ["unstarted", "started"],
    backlog: ["backlog"],
    done: ["completed"],
    all: [],
  };

/** The view in a URL value; anything else is All. */
export function readView(value: unknown): IssueView {
  return issueViews.find((view) => view.id === value)?.id ?? "all";
}

/** The toolbar's filters. Empty strings mean "any". */
export interface IssueFilters {
  readonly q: string;
  readonly type: IssueType | "";
  /** "0" to "4", or "" for any. */
  readonly priority: string;
  readonly assignee: "me" | "none" | "";
  /** "me", "none" (no owner), a person's user id, or "" for anyone. */
  readonly owner: string;
  /** A label id, or "" for any. */
  readonly label: string;
  readonly hasEvidence?: boolean | undefined;
}

export const noFilters: IssueFilters = {
  q: "",
  type: "",
  priority: "",
  assignee: "",
  owner: "",
  label: "",
};

/**
 * The people filters a list offers. My issues' tabs already say who is
 * assigned, and its "I own" tab who owns.
 */
export interface FilterFields {
  readonly assignee: boolean;
  readonly owner: boolean;
}

/** Project issues offer every filter. */
export const allFilterFields: FilterFields = { assignee: true, owner: true };

/** The filters a tab of My issues offers. */
export function myIssuesFilterFields(tab: MyIssuesTab | null): FilterFields {
  return { assignee: false, owner: tab !== "owned" };
}

/**
 * The filters as a list applies them: those it does not offer are blank.
 * Pages decide this once, and everything after reads the result: the
 * badge, the empty state and the query builders below.
 */
export function applicableFilters(
  filters: IssueFilters,
  fields: FilterFields,
): IssueFilters {
  return {
    ...filters,
    assignee: fields.assignee ? filters.assignee : "",
    owner: fields.owner ? filters.owner : "",
  };
}

/** The API's search takes up to 200 characters. */
export const maxSearchLength = 200;

/** How many filters (not the search) apply, for the Filters button's badge. */
export function activeFilterCount(filters: IssueFilters) {
  return [
    filters.type,
    filters.priority,
    filters.assignee,
    filters.owner,
    filters.label,
  ].filter((value) => value !== "").length;
}

/** True when a search or any filter narrows the list. */
export function isFiltered(filters: IssueFilters) {
  return (
    filters.q.trim() !== "" ||
    filters.hasEvidence !== undefined ||
    activeFilterCount(filters) > 0
  );
}

function filterQuery(filters: IssueFilters) {
  const query: IssueQuery = {};
  const search = filters.q.trim().slice(0, maxSearchLength);

  if (search !== "") query.q = search;

  if (filters.type !== "") query.type = filters.type;

  if (filters.priority !== "") query.priority = [filters.priority];

  if (filters.assignee !== "") query.assignee = [filters.assignee];

  if (filters.owner !== "") query.owner = [filters.owner];

  if (filters.label !== "") query.label = [filters.label];

  if (filters.hasEvidence !== undefined)
    query.hasEvidence = filters.hasEvidence ? "true" : "false";

  return query;
}

/**
 * The query for one tab of My issues, from the filters as the tab applies
 * them (see `applicableFilters` and `myIssuesFilterFields`).
 */
export function myIssuesQuery(
  tab: MyIssuesTab,
  applied: IssueFilters,
): IssueQuery {
  const query: IssueQuery = {
    ...filterQuery(applied),
    order: "priority",
  };

  if (tab === "assigned") query.assignee = ["me"];
  else if (tab === "owned") query.owner = ["me"];
  else query.subscribed = "true";

  return query;
}

/**
 * The query for a project's view, from the filters as the page applies
 * them. The backlog keeps its manual order.
 */
export function projectIssuesQuery(
  projectKey: string,
  view: IssueView,
  applied: IssueFilters,
): IssueQuery {
  const query: IssueQuery = {
    ...filterQuery(applied),
    project: projectKey,
    order: view === "backlog" ? "manual" : "priority",
  };

  // The completed work count excludes trackers. Explicit Type filters still apply.
  if (view === "done") query.type ??= "issue";

  const stateTypes = viewStateTypes[view];

  if (stateTypes.length > 0) query.stateType = [...stateTypes];

  return query;
}
