import { queryOptions } from "@tanstack/react-query";

import { projectKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

export const projectRepositoriesQuery = (api: ApiClient, reference: string) =>
  queryOptions({
    queryKey: [...projectKeys.project(reference), "repositories"],
    queryFn: async () =>
      api.unwrap(
        api.client.GET("/api/v1/projects/{reference}/repositories", {
          params: { path: { reference } },
        }),
      ),
  });

export async function setProjectRepositories(
  api: ApiClient,
  reference: string,
  version: number,
  repositories: string[],
) {
  return api.unwrap(
    api.client.PUT("/api/v1/projects/{reference}/repositories", {
      params: { path: { reference } },
      body: { version, repositories },
    }),
  );
}
