/**
 * What an issue list asks the API for: the tabs of My issues, the views of a
 * project's issues, and the toolbar's filters.
 */
import type { IssueQuery, IssueType } from "./types.ts";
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

/** The tabs of My issues. */
export type MyIssuesTab = "assigned" | "owned" | "following";

export interface TabChoice {
  readonly id: MyIssuesTab;
  readonly label: string;
  readonly empty: string;
}

export const myIssuesTabs: readonly TabChoice[] = [
  {
    id: "assigned",
    label: "Assigned to me",
    empty: "Issues appear here when someone assigns them to you.",
  },
  {
    id: "owned",
    label: "I own",
    empty: "Issues appear here when you own them: the work is done for you.",
  },
  {
    id: "following",
    label: "Following",
    empty: "Issues appear here when you follow them.",
  },
];

/** The view in a URL value; anything else is All. */
export function readView(value: unknown): IssueView {
  return issueViews.find((view) => view.id === value)?.id ?? "all";
}

/** The tab in a URL value, or undefined. */
export function readTab(value: unknown): MyIssuesTab | undefined {
  return myIssuesTabs.find((tab) => tab.id === value)?.id;
}

/** The toolbar's filters. Empty strings mean "any". */
export interface IssueFilters {
  readonly q: string;
  readonly type: IssueType | "";
  /** "0" to "4", or "" for any. */
  readonly priority: string;
  readonly assignee: "me" | "none" | "";
  /** A label id, or "" for any. */
  readonly label: string;
}

export const noFilters: IssueFilters = {
  q: "",
  type: "",
  priority: "",
  assignee: "",
  label: "",
};

/** The API's search takes up to 200 characters. */
export const maxSearchLength = 200;

/** How many filters (not the search) are set, for the Filters button's badge. */
export function activeFilterCount(filters: IssueFilters) {
  return [
    filters.type,
    filters.priority,
    filters.assignee,
    filters.label,
  ].filter((value) => value !== "").length;
}

/** True when a search or any filter narrows the list. */
export function isFiltered(filters: IssueFilters) {
  return filters.q.trim() !== "" || activeFilterCount(filters) > 0;
}

/** One page of a list holds at most this many rows. */
export const listPageSize = 200;

/** Lists read at most this many pages. */
export const maxListPages = 5;

function filterQuery(filters: IssueFilters, withAssignee: boolean) {
  const query: IssueQuery = {};
  const search = filters.q.trim().slice(0, maxSearchLength);

  if (search !== "") query.q = search;

  if (filters.type !== "") query.type = filters.type;

  if (filters.priority !== "") query.priority = [filters.priority];

  if (withAssignee && filters.assignee !== "")
    query.assignee = [filters.assignee];

  if (filters.label !== "") query.label = [filters.label];

  return query;
}

/** The query for one tab of My issues. The assignee filter never applies there. */
export function myIssuesQuery(
  tab: MyIssuesTab,
  filters: IssueFilters,
): IssueQuery {
  const query: IssueQuery = {
    ...filterQuery(filters, false),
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
    ...filterQuery(filters, true),
    project: projectKey,
    order: view === "backlog" ? "manual" : "priority",
  };

  const stateTypes = viewStateTypes[view];

  if (stateTypes.length > 0) query.stateType = [...stateTypes];

  return query;
}
