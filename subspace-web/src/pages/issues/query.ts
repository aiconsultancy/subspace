/**
 * What an issue list asks the API for: the views of a project's issues, the
 * toolbar's filters, and the queries of My issues' tabs.
 */
import type { IssueQuery, IssueType } from "@/integrations/issues/types.ts";
import type { MyIssuesTab } from "./my-issues-tabs.ts";
import type { StateType } from "@/lib/format/statuses.ts";

/** A project's views: Active (todo and in progress), Backlog, All. */
export type IssueView = "active" | "backlog" | "all";

export interface ViewChoice {
  readonly id: IssueView;
  readonly label: string;
  /** The empty state's text when nothing is filtered. */
  readonly empty: string;
}

export const issueViews: readonly ViewChoice[] = [
  { id: "active", label: "Active", empty: "No active issues." },
  { id: "backlog", label: "Backlog", empty: "No issues in the backlog." },
  { id: "all", label: "All", empty: "No issues in this project yet." },
];

const viewStateTypes: Readonly<Record<IssueView, readonly StateType[]>> = {
  active: ["unstarted", "started"],
  backlog: ["backlog"],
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

/** The API's search takes up to 200 characters. */
export const maxSearchLength = 200;

/**
 * How many filters (not the search) the list applies, for the Filters
 * button's badge. A filter the list does not offer is not counted.
 */
export function activeFilterCount(
  filters: IssueFilters,
  fields: FilterFields = allFilterFields,
) {
  return [
    filters.type,
    filters.priority,
    fields.assignee ? filters.assignee : "",
    fields.owner ? filters.owner : "",
    filters.label,
  ].filter((value) => value !== "").length;
}

/** True when a search or any filter the list offers narrows it. */
export function isFiltered(
  filters: IssueFilters,
  fields: FilterFields = allFilterFields,
) {
  return filters.q.trim() !== "" || activeFilterCount(filters, fields) > 0;
}

function filterQuery(filters: IssueFilters, fields: FilterFields) {
  const query: IssueQuery = {};
  const search = filters.q.trim().slice(0, maxSearchLength);

  if (search !== "") query.q = search;

  if (filters.type !== "") query.type = filters.type;

  if (filters.priority !== "") query.priority = [filters.priority];

  if (fields.assignee && filters.assignee !== "")
    query.assignee = [filters.assignee];

  if (fields.owner && filters.owner !== "") query.owner = [filters.owner];

  if (filters.label !== "") query.label = [filters.label];

  return query;
}

/**
 * The query for one tab of My issues. The assignee filter never applies
 * there, nor the owner filter on "I own".
 */
export function myIssuesQuery(
  tab: MyIssuesTab,
  filters: IssueFilters,
): IssueQuery {
  const query: IssueQuery = {
    ...filterQuery(filters, myIssuesFilterFields(tab)),
    order: "priority",
  };

  if (tab === "assigned") query.assignee = ["me"];
  else if (tab === "owned") query.owner = ["me"];
  else query.subscribed = "true";

  return query;
}

/** The query for a project's view. The backlog keeps its manual order. */
export function projectIssuesQuery(
  projectKey: string,
  view: IssueView,
  filters: IssueFilters,
): IssueQuery {
  const query: IssueQuery = {
    ...filterQuery(filters, allFilterFields),
    project: projectKey,
    order: view === "backlog" ? "manual" : "priority",
  };

  const stateTypes = viewStateTypes[view];

  if (stateTypes.length > 0) query.stateType = [...stateTypes];

  return query;
}
