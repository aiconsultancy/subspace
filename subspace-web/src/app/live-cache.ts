/**
 * What the live connection needs from the query cache: the identity and
 * the project directory, read as cached and reloaded on demand.
 */
import {
  cachedIdentity,
  noteAccessRequired,
  reloadIdentity,
} from "@/integrations/identity/queries.ts";
import {
  cachedProjectDirectory,
  liveProjectKeys,
  reloadProjectDirectory,
} from "@/integrations/projects/directory.ts";

import { focusManager, hashKey } from "@tanstack/react-query";

import { identityKeys } from "@/integrations/identity/keys.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { projectReads } from "@/integrations/projects/read-keys.ts";
import { invalidateShown } from "@/lib/query-client.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { LiveUpdatesOptions } from "@/lib/live/live-updates.ts";

export type LiveCacheOptions = Pick<
  LiveUpdatesOptions,
  | "reloadIdentity"
  | "waitForProjects"
  | "accessOnlyAllowed"
  | "readableKeys"
  | "reloadReadableKeys"
  | "onAccessRequired"
> & { readonly refreshWorkScope: () => void };

export function liveCacheOptions(
  queryClient: QueryClient,
  api: ApiClient,
): LiveCacheOptions {
  let refreshed: ReturnType<QueryClient["getQueryState"]>;

  return {
    reloadIdentity: async (changed) => {
      refreshed = undefined;

      if (!changed && !focusManager.isFocused()) {
        await invalidateShown(queryClient, { queryKey: identityKeys.all });

        return;
      }

      await reloadIdentity(queryClient, api, (state) => {
        refreshed = state;
      });
    },
    refreshWorkScope: () => {
      // Only skip the directory refreshed by this reconnect. All other
      // initiative reads still need to catch up on missed events.
      const current = refreshed;
      refreshed = undefined;
      void invalidateShown(queryClient, {
        queryKey: initiativeKeys.all,
        predicate: (query) => query.state !== current,
      });
      void invalidateShown(queryClient, { queryKey: projectReads.directory });
    },
    accessOnlyAllowed: () => cachedIdentity(queryClient) !== undefined,
    waitForProjects: () =>
      cachedIdentity(queryClient)?.me.initiativeAccessMode === "organisation",
    readableKeys: () => {
      const projects = cachedProjectDirectory(queryClient);

      return projects ? liveProjectKeys(projects) : null;
    },
    reloadReadableKeys: async () =>
      liveProjectKeys(await reloadProjectDirectory(queryClient, api)),
    onAccessRequired: () => {
      noteAccessRequired(queryClient);
    },
  };
}

/**
 * Calls `onChange` when a newly loaded identity or project directory
 * changes what the stream depends on: the access mode or the readable
 * projects. Other loads, such as the identity reload after every
 * reconnection, and every other query, leave it alone.
 */
export function watchStreamScope(
  queryClient: QueryClient,
  cache: LiveCacheOptions,
  onChange: () => void,
) {
  const inputs = new Set([
    hashKey(identityKeys.all),
    hashKey(projectReads.directory),
  ]);

  const scopeNow = () => {
    const keys = cache.readableKeys();

    return JSON.stringify([
      cache.accessOnlyAllowed(),
      keys ? [...keys].toSorted() : null,
    ]);
  };

  let scope = scopeNow();

  return queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type !== "updated" ||
      event.action.type !== "success" ||
      !inputs.has(event.query.queryHash)
    )
      return;

    const next = scopeNow();

    if (next === scope) return;

    scope = next;
    onChange();
  });
}
