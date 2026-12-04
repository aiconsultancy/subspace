/**
 * The decisions log's filters live in the address so a view can be linked:
 * `/decisions?status=accepted&project=PLAT&maker=agent&q=tokens`. No
 * `status` is the Proposed tab; `status=all` is every status. Withdrawn and
 * Assigned to me count only where the API serves the decision lifecycle.
 */
import type {
  DecisionFilters,
  DecisionStatus,
} from "@/integrations/decisions/types.ts";

/** The `/me.features` flag for assignment, withdrawal, comments and primary issues. */
export const lifecycleFeature = "decisionLifecycle";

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
  readonly q?: string | undefined;
}

/** Whether the API serves the decision lifecycle. */
export function lifecycleIn(features: readonly string[]) {
  return features.includes(lifecycleFeature);
}

function readStatus(value: string | undefined, lifecycle: boolean) {
  if (value === allStatuses) return null;

  const status = statuses.find((item) => item === value);

  if (status === undefined || (status === "withdrawn" && !lifecycle))
    return defaultStatus;

  return status;
}

/** The filters in the address; unknown values fall back to the defaults. */
export function readFilters(
  search: DecisionsSearch,
  lifecycle: boolean,
): DecisionFilters {
  const project = search.project?.trim().toUpperCase() ?? "";
  const maker = makers.find((item) => item === search.maker) ?? null;

  return {
    status: readStatus(search.status, lifecycle),
    project: project === "" ? null : project,
    maker,
    assignedToMe: lifecycle && search.assignedToMe === true,
    q: search.q?.trim() ?? "",
  };
}

/** Any filter besides the status tab. */
export function hasFilters(filters: DecisionFilters) {
  return (
    filters.project !== null ||
    filters.maker !== null ||
    filters.assignedToMe ||
    filters.q !== ""
  );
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
    q: filters.q === "" ? undefined : filters.q,
  };
}
