import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { fetchProjectDirectory } from "./api.ts";
import { projectKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { Project } from "./types.ts";

/**
 * The project directory: every readable project, archived included. Pages
 * use it to resolve keys and names; live updates use it to know which keys
 * a stream may watch.
 */
export function projectDirectoryQuery(api: ApiClient) {
  return queryOptions({
    queryKey: projectKeys.directory,
    queryFn: async () => fetchProjectDirectory(api),
  });
}

export function cachedProjectDirectory(queryClient: QueryClient) {
  return queryClient.getQueryData<readonly Project[]>(projectKeys.directory);
}

/** Loads the directory afresh. */
export async function reloadProjectDirectory(
  queryClient: QueryClient,
  api: ApiClient,
) {
  return queryClient.query({
    ...projectDirectoryQuery(api),
    staleTime: 0,
  });
}

export function useProjectDirectory() {
  const { api } = useServices();

  return useQuery(projectDirectoryQuery(api));
}
