import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { fetchOwnDevices } from "./api.ts";
import { pairingKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

export function ownDevicesQuery(api: ApiClient) {
  return queryOptions({
    queryKey: pairingKeys.devices,
    queryFn: async () => fetchOwnDevices(api),
  });
}

/** The person's devices, while `enabled` (the drawer is open). */
export function useOwnDevices(enabled: boolean) {
  const { api } = useServices();

  return useQuery({ ...ownDevicesQuery(api), enabled });
}
