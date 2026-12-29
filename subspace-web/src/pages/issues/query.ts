/**
 * What an issue list asks the API for: the views of a project's issues, the
 * toolbar's filters, and the queries of My issues' tabs.
 */
import { maxSearchLength } from "./filters.ts";
import { isClosedType } from "./workflow.ts";

import type { IssueFilters } from "./filters.ts";
import type { IssueQuery } from "@/integrations/issues/types.ts";
import type { MyIssuesTab } from "./my-issues-tab.ts";
import type { StateType } from "@/lib/format/statuses.ts";

/** A project's views: Active, Backlog, Done and All. */
export type IssueView = "active" | "backlog" | "done" | "all";

export interface ViewChoice {
  readonly id: IssueView;
  readonly label: string;
  /** The empty state's text when nothing is filtered. */
  readonly empty: string;
  /** The state types this view asks for. An empty list means every state. */
  readonly stateTypes: readonly StateType[];
  /** Overrides the list's default fold policy for closed groups. */
  readonly isInitiallyFolded?: (type: StateType) => boolean;
}

export const issueViews: Readonly<Record<IssueView, ViewChoice>> = {
  active: {
    id: "active",
    label: "Active",
    empty: "No active issues.",
    stateTypes: ["unstarted", "started"],
  },
  backlog: {
    id: "backlog",
    label: "Backlog",
    empty: "No issues in the backlog.",
    stateTypes: ["backlog"],
  },
  done: {
    id: "done",
    label: "Done",
    empty: "No completed issues.",
    stateTypes: ["completed"],
    isInitiallyFolded: (type) => type !== "completed" && isClosedType(type),
  },
  all: {
    id: "all",
    label: "All",
    empty: "No issues in this project yet.",
    stateTypes: [],
  },
};

export const issueViewChoices = Object.values(issueViews);

/** The view in a URL value; anything else is All. */
export function readView(value: unknown): IssueView {
  return issueViewChoices.find((view) => view.id === value)?.id ?? "all";
}

/** An explicit patch to clear every filter in one update. */
export const noFilters: IssueFilters = {
  q: undefined,
  type: undefined,
  hasEvidence: undefined,
  priority: undefined,
  assignee: undefined,
  owner: undefined,
  label: undefined,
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
    assignee: fields.assignee ? filters.assignee : undefined,
    owner: fields.owner ? filters.owner : undefined,
  };
}

/** How many filters (not the search) apply, for the Filters button's badge. */
export function activeFilterCount(filters: IssueFilters) {
  return (
    [
      filters.type,
      filters.priority,
      filters.assignee?.length ? filters.assignee : undefined,
      filters.owner?.length ? filters.owner : undefined,
      filters.label,
    ].filter((value) => value !== undefined).length +
    Number(filters.hasEvidence !== undefined)
  );
}

/** True when a search or any filter narrows the list. */
export function isFiltered(filters: IssueFilters) {
  return Boolean(filters.q?.trim()) || activeFilterCount(filters) > 0;
}

function filterQuery(filters: IssueFilters) {
  const query: IssueQuery = {};
  const search = filters.q?.trim().slice(0, maxSearchLength);

  if (search) query.q = search;

  if (filters.type !== undefined) query.type = filters.type;

  if (filters.hasEvidence !== undefined)
    query.hasEvidence = filters.hasEvidence ? "true" : "false";

  if (filters.priority !== undefined)
    query.priority = [String(filters.priority)];

  if (filters.assignee?.length) query.assignee = [...filters.assignee];

  if (filters.owner?.length) query.owner = [...filters.owner];

  if (filters.label !== undefined) query.label = [filters.label];

  return query;
}

/**
 * The query for one tab of My issues, from the filters as the tab applies
 * them (see `applicableFilters` and `myIssuesFilterFields`).
 */
export function myIssuesQuery(
  tab: MyIssuesTab,
  applied: IssueFilters,
  projectKey?: string,
  projectIds?: string[],
): IssueQuery {
  const query: IssueQuery = {
    ...filterQuery(applied),
    order: "priority",
  };

  if (projectKey) query.project = projectKey;
  else if (projectIds) query.projectIds = projectIds;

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
  projectKey: string | undefined,
  view: IssueView,
  applied: IssueFilters,
  projectIds?: string[],
): IssueQuery {
  const query: IssueQuery = {
    ...filterQuery(applied),
    order: view === "backlog" && projectKey ? "manual" : "priority",
  };

  if (projectKey) query.project = projectKey;
  else if (projectIds) query.projectIds = projectIds;

  const { stateTypes } = issueViews[view];

  if (stateTypes.length > 0) query.stateType = [...stateTypes];

  return query;
}
