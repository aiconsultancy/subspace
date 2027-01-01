import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import {
  fleetAccessQuery,
  fleetDirectoryQuery,
} from "@/integrations/fleets/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  useOnDirectoryChange,
  useRefreshReads,
} from "@/integrations/live/hooks.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { fleetAccessLost } from "./fleet-access.ts";
import { useFleetSelection } from "./use-fleet-selection.ts";

/** Reads the fleet directory and access for the current selection. */
export function useFleetAccess() {
  const { api } = useServices();
  const { subject, fleet } = useSearch({ from: "/_shell/admin_/fleet-access" });
  const { me } = useIdentity();

  const { fleets, fleetId, handleSelectFleet } = useFleetSelection(
    "/admin/fleet-access",
    fleet,
  );

  const access = useQuery(fleetAccessQuery(api, fleetId));

  const data = fleetAccessLost(access.error) ? undefined : access.data;

  const failure =
    (fleets.data === undefined ? fleets.error : null) ??
    (data === undefined ? access.error : null);

  const loading = fleets.isPending || (fleetId !== "" && access.isPending);

  function handleRefresh() {
    void fleets.refetch();

    if (fleetId !== "") void access.refetch();
  }

  const refreshReads = useRefreshReads();

  useOnDirectoryChange(() => {
    for (const { queryKey } of [
      fleetDirectoryQuery(api),
      fleetAccessQuery(api, fleetId),
    ])
      refreshReads({ queryKey });
  });

  return {
    fleetId,
    fleets: fleets.data,
    handleSelectFleet,
    data,
    selfId: me.userId,
    subject,
    failure: failure === null ? null : toApiError(failure),
    loading,
    handleRefresh,
    refreshing: fleets.isFetching || access.isFetching,
    failedRefresh:
      (fleets.isError && fleets.data !== undefined) ||
      (access.isError && data !== undefined),
    accessStale: access.isError || access.isFetching,
  };
}
