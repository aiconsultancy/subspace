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

import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  refreshDecisionCards,
  refreshTiles,
} from "@/integrations/refs/refresh.ts";
import { hashKey } from "@tanstack/react-query";

import { identityKeys } from "@/integrations/identity/keys.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { projectReads } from "@/integrations/projects/read-keys.ts";

import type { Query, QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { LiveEvent, LiveUpdatesOptions } from "@/lib/live/live-updates.ts";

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
    reloadIdentity: async () => {
      refreshed = undefined;
      await reloadIdentity(queryClient, api, (state) => {
        refreshed = state;
      });
    },
    refreshWorkScope: () => {
      // Only skip the directory refreshed by this reconnect. All other
      // initiative reads still need to catch up on missed events.
      const current = refreshed;
      refreshed = undefined;
      void queryClient.invalidateQueries({
        queryKey: initiativeKeys.all,
        predicate: (query) => query.state !== current,
      });
      void queryClient.invalidateQueries({ queryKey: projectReads.directory });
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

/** Refreshes what a live event may have changed on the tiles. */
export function refreshReferences(client: QueryClient, event: LiveEvent) {
  if (event.type === "issueChanged")
    refreshIssues(client, event.change.identifier);

  if (event.type === "decisionChanged")
    refreshDecisionCards(client, [event.decisionId, event.identifier]);

  if (event.type === "ready" && event.reconnected) refreshIssues(client);
}

/** Tiles read cards of their own, but on an API without cards an issue's tile
 * resolves through the detail cache. Restart pre-event reads there once, without
 * touching nested activity, evidence, comments or attachment queries. */
function refreshIssues(client: QueryClient, identifier?: string) {
  // Navigation can keep the stream open while list hooks are unmounted.
  // Leave their reads stale for the next visit, with no background fetch.
  void client.invalidateQueries({
    queryKey: issueKeys.all,
    type: "inactive",
    refetchType: "none",
  });

  const issues = {
    queryKey: identifier
      ? [...issueKeys.details, identifier]
      : issueKeys.details,
    exact: identifier !== undefined,
    predicate: (query: Query) =>
      query.queryKey.length === issueKeys.details.length + 1,
  };

  void client.invalidateQueries({ ...issues, refetchType: "none" });

  // A refetch would join a first read, though it may predate the event. Cancel
  // silently, so that whoever waits for the old read gets the new one.
  for (const query of client
    .getQueryCache()
    .findAll({ ...issues, fetchStatus: "fetching" })) {
    void query.cancel({ silent: true });
    void Promise.allSettled([query.fetch()]);
  }

  refreshTiles(client, identifier);
}
