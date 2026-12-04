/**
 * What the live connection needs from the query cache: the identity and
 * the project directory, read as cached and reloaded on demand.
 */
import {
  cachedIdentity,
  noteAccessRequired,
  reloadIdentity,
} from "@/integrations/identity/queries.ts";
import { liveProjectKeys } from "@/integrations/projects/directory.ts";
import {
  cachedProjectDirectory,
  reloadProjectDirectory,
} from "@/integrations/projects/queries.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { LiveUpdatesOptions } from "@/lib/live/live-updates.ts";

export type LiveCacheOptions = Pick<
  LiveUpdatesOptions,
  | "reloadIdentity"
  | "accessOnlyAllowed"
  | "readableKeys"
  | "reloadReadableKeys"
  | "onAccessRequired"
>;

export function liveCacheOptions(
  queryClient: QueryClient,
  api: ApiClient,
): LiveCacheOptions {
  return {
    reloadIdentity: async () => {
      await reloadIdentity(queryClient, api);
    },
    accessOnlyAllowed: () =>
      cachedIdentity(queryClient)?.me.initiativeAccessMode === "scoped",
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
