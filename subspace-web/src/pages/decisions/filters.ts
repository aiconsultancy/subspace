/**
 * The decisions log's filters live in the address so a view can be linked:
 * `/decisions?status=accepted&project=PLAT&maker=agent&q=tokens`. No
 * `status` is the Proposed tab; `status=all` is every status.
 */
import type {
  DecisionFilters,
  DecisionStatus,
} from "@/integrations/decisions/types.ts";

export const defaultStatus: DecisionStatus = "proposed";

/** The `status` value for every status. */
export const allStatuses = "all";

const statuses: readonly DecisionStatus[] = [
  "proposed",
  "accepted",
  "rejected",
  "superseded",
  "withdrawn",
];

const makers = ["human", "agent"] as const;

/** The address's search values, as the route reads them. */
export interface DecisionsSearch {
  readonly status?: string | undefined;
  readonly project?: string | undefined;
  readonly maker?: string | undefined;
  readonly assignedToMe?: boolean | undefined;
  readonly assigneeId?: string | undefined;
  readonly q?: string | undefined;
}

export function isAssigneeId(value: string) {
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
}

function readStatus(value: string | undefined) {
  if (value === allStatuses) return null;

  return statuses.find((item) => item === value) ?? defaultStatus;
}

/** The filters in the address; unknown values fall back to the defaults. */
export function readFilters(search: DecisionsSearch): DecisionFilters {
  const project = search.project?.trim().toUpperCase() ?? "";
  const assignee = search.assigneeId?.toLowerCase() ?? "";
  const maker = makers.find((item) => item === search.maker) ?? null;

  return {
    status: readStatus(search.status),
    project: project === "" ? null : project,
    maker,
    assignedToMe: search.assignedToMe === true,
    assigneeId:
      search.assignedToMe !== true && isAssigneeId(assignee) ? assignee : null,
    q: search.q?.trim() ?? "",
  };
}

/** How many filters apply besides the status tab and the search. */
export function filterCount(filters: DecisionFilters) {
  return [
    filters.project !== null,
    filters.maker !== null,
    filters.assignedToMe || filters.assigneeId !== null,
  ].filter(Boolean).length;
}

/** Any filter besides the status tab. */
export function hasFilters(filters: DecisionFilters) {
  return filterCount(filters) > 0 || filters.q !== "";
}

/**
 * The address's search for a set of filters: Proposed writes no `status`,
 * every status writes `status=all`, and empty filters are left out.
 */
export function searchFor(filters: DecisionFilters): DecisionsSearch {
  const status =
    filters.status === defaultStatus
      ? undefined
      : (filters.status ?? allStatuses);

  return {
    status,
    project: filters.project ?? undefined,
    maker: filters.maker ?? undefined,
    assignedToMe: filters.assignedToMe ? true : undefined,
    assigneeId: filters.assignedToMe
      ? undefined
      : (filters.assigneeId ?? undefined),
    q: filters.q === "" ? undefined : filters.q,
  };
}
