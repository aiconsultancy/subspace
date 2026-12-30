import { queryOptions, useSuspenseQuery } from "@tanstack/react-query";

import { initiativeArchiveKey } from "@/integrations/initiatives/page-keys.ts";
import { useServices } from "@/app/services-context.ts";

import { fetchIdentity } from "./api.ts";
import { withAccessRequired } from "./identity.ts";
import { identityKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { Identity } from "./identity.ts";

type DirectoryWrite = (state: ReturnType<QueryClient["getQueryState"]>) => void;

/** The identity query. The shell's guard loads it before any page shows. */
export function identityQuery(api: ApiClient, onDirectory?: DirectoryWrite) {
  return queryOptions({
    queryKey: identityKeys.all,
    queryFn: async ({ client, signal }) => {
      const previous = client.getQueryState(initiativeArchiveKey);

      return fetchIdentity(api, (items) => {
        // Leave an independent refresh or a later access reset in control.
        if (
          !signal.aborted &&
          previous?.fetchStatus !== "fetching" &&
          client.getQueryState(initiativeArchiveKey) === previous
        ) {
          client.setQueryData(initiativeArchiveKey, items);
          onDirectory?.(client.getQueryState(initiativeArchiveKey));
        }
      });
    },
    staleTime: 60_000,
  });
}

/** The loaded identity, if any. */
export function cachedIdentity(queryClient: QueryClient) {
  return queryClient.getQueryData<Identity>(identityKeys.all);
}

/** Loads the identity afresh; the previous one stays until it arrives. */
export async function reloadIdentity(
  queryClient: QueryClient,
  api: ApiClient,
  onDirectory?: DirectoryWrite,
) {
  return queryClient.query({
    ...identityQuery(api, onDirectory),
    staleTime: 0,
  });
}

/** Marks the loaded identity as waiting after an "access required" answer. */
export function noteAccessRequired(queryClient: QueryClient) {
  const identity = cachedIdentity(queryClient);

  if (identity)
    queryClient.setQueryData(identityKeys.all, withAccessRequired(identity));
}

/**
 * The signed-in person, inside the shell (where the guard has loaded it).
 * Refreshes keep the last identity on screen.
 */
export function useIdentity() {
  const { api } = useServices();

  return useSuspenseQuery(identityQuery(api)).data;
}
