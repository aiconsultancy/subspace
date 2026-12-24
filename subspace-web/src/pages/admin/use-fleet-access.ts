import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { fleetAccessQuery } from "@/integrations/fleets/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";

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

  const accessLost =
    isApiError(access.error, "forbidden") ||
    isApiError(access.error, "notFound");

  const data = accessLost ? undefined : access.data;

  const failure =
    (fleets.data === undefined ? fleets.error : null) ??
    (data === undefined ? access.error : null);

  const loading = fleets.isPending || (fleetId !== "" && access.isPending);

  function handleRefresh() {
    void fleets.refetch();

    if (fleetId !== "") void access.refetch();
  }

  useLiveRefresh([], handleRefresh);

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
