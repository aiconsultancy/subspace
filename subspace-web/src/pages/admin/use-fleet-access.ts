import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import {
  fleetAccessQuery,
  fleetDirectoryQuery,
} from "@/integrations/fleets/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";

/** Reads the fleet directory and access for the current selection. */
export function useFleetAccess() {
  const { api } = useServices();
  const { subject } = useSearch({ from: "/_shell/admin_/fleet-access" });
  const { me } = useIdentity();
  const [selected, setSelected] = useState("");
  const fleets = useQuery(fleetDirectoryQuery(api));

  const fleetId =
    fleets.data?.find((fleet) => fleet.id === selected)?.id ??
    fleets.data?.[0]?.id ??
    "";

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
    setSelected,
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
