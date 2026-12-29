import { useEffect, useRef } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { fleetActivityQuery } from "@/integrations/fleets/queries.ts";

import { useFleetSelection } from "./use-fleet-selection.ts";

import type { ActivityQuery } from "@/integrations/fleets/queries.ts";

export const outcomes = {
  failed: "Failed",
  waiting: "Waiting",
  ready: "Ready",
  info: "Information",
};

const route = getRouteApi("/_shell/admin/fleet-activity");

function isOutcome(value: string | undefined): value is keyof typeof outcomes {
  return value !== undefined && Object.hasOwn(outcomes, value);
}

/** The controls and activity query share one validated view of the link. */
function activityFilters(
  kind: string | undefined,
  outcome: string | undefined,
  subject: string | undefined,
) {
  const filters: ActivityQuery = {};

  if (isOutcome(outcome)) filters.outcome = outcome;

  if (kind === "repository.checkout") filters.kind = kind;

  if (subject) filters.subject = subject;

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

  const list = useRef<HTMLOListElement>(null);

  const pending = useRef<{
    index: number;
    cursor: string;
    button: HTMLButtonElement;
  } | null>(null);

  useEffect(() => {
    const target = pending.current;

    if (!target || activity.isFetchingNextPage) return;
    pending.current = null;

    if (
      activity.isFetchNextPageError ||
      activity.data?.pageParams.at(-1) !== target.cursor
    )
      return;

    if (
      document.activeElement !== target.button &&
      document.activeElement !== document.body
    )
      return;
    const first = list.current?.children.item(target.index);

    if (first instanceof HTMLElement) first.focus();
  }, [
    activity.data,
    activity.isFetchingNextPage,
    activity.isFetchNextPageError,
  ]);

  function loadOlder(button: HTMLButtonElement) {
    const cursor = activity.data?.pages.at(-1)?.nextCursor;

    if (activity.isFetching || !cursor) return;
    pending.current = {
      index: rows.length,
      cursor,
      button,
    };
    void activity.fetchNextPage();
  }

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
    list,
    loadOlder,
    problem,
    refresh,
  };
}

export type FleetActivity = ReturnType<typeof useFleetActivity>;
