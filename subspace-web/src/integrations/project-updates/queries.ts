import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { fetchLatestUpdate } from "./api.ts";
import { projectUpdateKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

export function latestUpdateQuery(api: ApiClient, projectKey: string) {
  return queryOptions({
    queryKey: projectUpdateKeys.latest(projectKey),
    queryFn: async () => fetchLatestUpdate(api, projectKey),
  });
}

/** A project's latest update; `enabled` waits until the project has loaded. */
export function useLatestUpdate(projectKey: string, enabled = true) {
  const { api } = useServices();

  return useQuery({ ...latestUpdateQuery(api, projectKey), enabled });
}
