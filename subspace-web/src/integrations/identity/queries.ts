import {
  focusManager,
  queryOptions,
  useSuspenseQuery,
} from "@tanstack/react-query";

import { initiativeArchiveKey } from "@/integrations/initiatives/page-keys.ts";
import { useServices } from "@/app/services-context.ts";

import { fetchIdentity } from "./api.ts";
import { withAccessRequired } from "./identity.ts";
import { identityKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { Identity } from "./identity.ts";

/** The identity query. The shell's guard loads it before any page shows. */
export function identityQuery(api: ApiClient) {
  return queryOptions({
    queryKey: identityKeys.all,
    queryFn: async ({ client, signal }) => {
      const previous = client.getQueryState(initiativeArchiveKey);

      // The signal also ends it with the session, whose position in the stream it brings.
      return fetchIdentity(api, signal, (items) => {
        // Leave an independent refresh or a later access reset in control.
        if (
          signal.aborted ||
          previous?.fetchStatus === "fetching" ||
          client.getQueryState(initiativeArchiveKey) !== previous
        )
          return;

        if (items) client.setQueryData(initiativeArchiveKey, items);
        else
          void client.invalidateQueries({
            queryKey: initiativeArchiveKey,
            // As `refreshReads` does, which has no room in the entry bundle:
            // a hidden tab reads once it is seen.
            refetchType: focusManager.isFocused() ? "active" : "none",
          });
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
export async function reloadIdentity(queryClient: QueryClient, api: ApiClient) {
  return queryClient.query({
    ...identityQuery(api),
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
