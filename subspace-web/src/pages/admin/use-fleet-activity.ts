import { useInfiniteQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { fleetActivityQuery } from "@/integrations/fleets/queries.ts";

import { useFleetSelection } from "./use-fleet-selection.ts";

import type { ActivityQuery } from "@/integrations/fleets/queries.ts";

export const outcomes = {
  ready: "Ready",
  waiting: "Waiting",
  failed: "Failed",
  info: "Information",
};

const route = getRouteApi("/_shell/admin/fleet-activity");

export const repositoryLimit = 160;

function isOutcome(value: string | undefined): value is keyof typeof outcomes {
  return value !== undefined && Object.hasOwn(outcomes, value);
}

/** The controls and activity query share one validated view of the link. */
function activityFilters(
  kind: string | undefined,
  outcome: string | undefined,
  repository: string | undefined,
) {
  const filters: ActivityQuery = {};
  const subject = repository?.toLowerCase();

  if (isOutcome(outcome)) filters.outcome = outcome;

  if (kind === "repository.checkout") filters.kind = kind;

  if (subject && subject.length <= repositoryLimit) filters.subject = subject;

  return filters;
}

export function useFleetActivity() {
  const { api } = useServices();
  const search = route.useSearch();
  const navigate = route.useNavigate();

  const { fleets, fleetId, handleSelectFleet } = useFleetSelection(
    "/admin/fleet-activity",
    search.fleet,
  );

  const filters = activityFilters(
    search.kind,
    search.outcome,
    search.repository,
  );

  function update(filtersToApply: Partial<typeof search>) {
    void navigate({
      search: (previous) => ({ ...previous, ...filtersToApply }),
    });
  }

  const activity = useInfiniteQuery(fleetActivityQuery(api, fleetId, filters));

  const rows = activity.data?.pages.flatMap(({ items }) => items) ?? [];

  const directoryProblem = fleets.data === undefined ? fleets.error : null;
  const activityProblem = activity.data === undefined ? activity.error : null;
  const problem = directoryProblem ?? activityProblem;

  function refresh() {
    void fleets.refetch();

    if (fleetId) void activity.refetch();
  }

  return {
    fleets,
    fleetId,
    handleSelectFleet,
    activity,
    filters,
    update,
    rows,
    problem,
    refresh,
  };
}
