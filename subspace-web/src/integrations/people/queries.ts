import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { fetchPendingAccess } from "./api.ts";
import { peopleKeys } from "./keys.ts";

import type { Identity } from "@/integrations/identity/identity.ts";
import type { ApiClient } from "@/lib/api/client.ts";

/**
 * The awaiting-access count for the People badge. Only administrators on
 * an API with the access contract load it.
 */
export function pendingAccessQuery(api: ApiClient, identity: Identity) {
  return queryOptions({
    queryKey: peopleKeys.pendingAccess,
    queryFn: async () => fetchPendingAccess(api, identity.me.userId),
    enabled: identity.me.isAdmin && identity.contractSupported,
  });
}

export function usePendingAccess(identity: Identity) {
  const { api } = useServices();

  return useQuery(pendingAccessQuery(api, identity));
}
