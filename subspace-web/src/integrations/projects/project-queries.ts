import { queryOptions, useQueries, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { fetchProgress, fetchProject, fetchTrackers } from "./project-api.ts";
import { projectPageKeys } from "./project-keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

export function projectQuery(api: ApiClient, projectKey: string) {
  return queryOptions({
    queryKey: projectPageKeys.detail(projectKey),
    queryFn: async () => fetchProject(api, projectKey),
  });
}

export function trackersQuery(api: ApiClient, projectKey: string) {
  return queryOptions({
    queryKey: projectPageKeys.trackers(projectKey),
    queryFn: async () => fetchTrackers(api, projectKey),
  });
}

export function progressQuery(api: ApiClient, projectKey: string) {
  return queryOptions({
    queryKey: projectPageKeys.progress(projectKey),
    queryFn: async () => fetchProgress(api, projectKey),
  });
}

export function useProject(projectKey: string) {
  const { api } = useServices();

  return useQuery(projectQuery(api, projectKey));
}

export function useTrackers(projectKey: string) {
  const { api } = useServices();

  return useQuery(trackersQuery(api, projectKey));
}

export function useProgress(projectKey: string) {
  const { api } = useServices();

  return useQuery(progressQuery(api, projectKey));
}

/** Issue progress for every listed project, read in one parallel round. */
export function useProgressFor(projectKeys: readonly string[]) {
  const { api } = useServices();

  return useQueries({
    queries: projectKeys.map((key) => progressQuery(api, key)),
  });
}
