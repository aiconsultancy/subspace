import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import type { SearchQuery, SearchResults } from "./types.ts";

/** One bounded page of current search results, cancelled when the query changes. */
export function useGlobalSearch(user: string, query: SearchQuery) {
  const { api } = useServices();

  const params = { q: query.q };

  const request: SearchQuery = params;

  if (query.project) request.project = query.project;

  if (query.types) request.types = query.types;

  return useQuery({
    queryKey: ["global-search", user, query],
    enabled: query.q !== "",
    queryFn: async ({ signal }): Promise<SearchResults> =>
      api.unwrap(
        api.client.GET("/api/v1/search", {
          params: { query: request },
          signal,
        }),
      ),
    gcTime: 0,
    retry: false,
  });
}
