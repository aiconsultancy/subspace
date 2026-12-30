import { queryOptions, useQueries, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import {
  fetchProgress,
  fetchProject,
  fetchProjectAttachments,
  progressReader,
} from "./api.ts";
import { projectKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

export function projectQuery(api: ApiClient, projectKey: string) {
  return queryOptions({
    queryKey: projectKeys.detail(projectKey),
    queryFn: async () => fetchProject(api, projectKey),
  });
}

export function progressQuery(api: ApiClient, projectKey: string) {
  return queryOptions({
    queryKey: projectKeys.progress(projectKey),
    queryFn: async () => fetchProgress(api, projectKey),
  });
}

export function useProject(projectKey: string) {
  const { api } = useServices();

  return useQuery(projectQuery(api, projectKey));
}

export function useProgress(projectKey: string) {
  const { api } = useServices();

  return useQuery(progressQuery(api, projectKey));
}

/** Issue progress for every listed project, read in one parallel round. */
export function useProgressFor(keys: readonly string[]) {
  const { api } = useServices();

  const read = progressReader(api);

  return useQueries({
    queries: keys.map((key) =>
      queryOptions({
        queryKey: projectKeys.progress(key),
        queryFn: async () => read(key),
      }),
    ),
  });
}

export function useProjectAttachments(projectKey: string) {
  const { api } = useServices();

  return useQuery({
    queryKey: projectKeys.attachments(projectKey),
    queryFn: async () => fetchProjectAttachments(api, projectKey),
  });
}
