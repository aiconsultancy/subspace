import { queryOptions, useQuery } from "@tanstack/react-query";

import type { ApiClient } from "@/lib/api/client.ts";

export const initiativeRepositoriesQuery = (api: ApiClient, id: string) =>
  queryOptions({
    queryKey: ["initiatives", id, "repositories"],
    queryFn: async () =>
      api.unwrap(
        api.client.GET("/api/v1/initiatives/{id}/repositories", {
          params: { path: { id } },
        }),
      ),
  });

export function useInitiativeRepositories(api: ApiClient, id: string) {
  return useQuery(initiativeRepositoriesQuery(api, id));
}

export async function setInitiativeRepository(
  api: ApiClient,
  id: string,
  body: { version: number; repository: string; fleetCheckoutEnabled: boolean },
) {
  return api.unwrap(
    api.client.PUT("/api/v1/initiatives/{id}/repositories", {
      params: { path: { id } },
      body,
    }),
  );
}

export async function removeInitiativeRepository(
  api: ApiClient,
  id: string,
  version: number,
  repository: string,
) {
  return api.unwrap(
    api.client.DELETE("/api/v1/initiatives/{id}/repositories", {
      params: { path: { id }, query: { version: String(version), repository } },
    }),
  );
}

export async function setInitiativeFleets(
  api: ApiClient,
  id: string,
  version: number,
  fleetIds: string[],
) {
  return api.unwrap(
    api.client.PUT("/api/v1/initiatives/{id}/fleets", {
      params: { path: { id } },
      body: { version, fleetIds },
    }),
  );
}
