import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { operations } from "@/lib/api/generated/schema.d.ts";

export type ActivityQuery = NonNullable<
  operations["fleets.fleetActivity"]["parameters"]["query"]
>;

export const fleetDirectoryQuery = (api: ApiClient) =>
  queryOptions({
    queryKey: ["fleets", "directory"],
    queryFn: async () => {
      const { items } = await collectPages(async (query) =>
        api.unwrap(api.client.GET("/api/v1/fleets", { params: { query } })),
      );

      return items;
    },
  });

/** Every effective fleet role, including observers who can read crew changes. */
export const fleetRolesQuery = (api: ApiClient) =>
  queryOptions({
    queryKey: ["fleets", "mine"],
    queryFn: async () => {
      const { items } = await api.unwrap(api.client.GET("/api/v1/me/fleets"));

      return items;
    },
  });

/** The fleets the person commands or administers, with permission to send messages. */
export const operatedFleetsQuery = (api: ApiClient) =>
  queryOptions({
    ...fleetRolesQuery(api),
    select: (items) =>
      items.flatMap(({ id, role, canMessage }) =>
        role === "observer" ? [] : [{ id, canMessage }],
      ),
  });

export const fleetActivityQuery = (
  api: ApiClient,
  fleetId: string,
  filters: Omit<ActivityQuery, "cursor" | "limit">,
) =>
  infiniteQueryOptions({
    queryKey: ["fleets", fleetId, "activity", filters],
    enabled: fleetId !== "",
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const query = { ...filters };

      if (pageParam !== undefined) Object.assign(query, { cursor: pageParam });

      return api.unwrap(
        api.client.GET("/api/v1/fleets/{fleetId}/activity", {
          params: {
            path: { fleetId },
            query,
          },
        }),
      );
    },
    getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
  });

/** Effective access for the signed-in person and grants if they can manage them. */
export const fleetAccessQuery = (api: ApiClient, fleetId: string) =>
  queryOptions({
    queryKey: ["fleets", "directory", fleetId, "access"],
    enabled: fleetId !== "",
    staleTime: 0,
    queryFn: async () =>
      api.unwrap(
        api.client.GET("/api/v1/fleets/{fleetId}/access", {
          params: { path: { fleetId } },
        }),
      ),
  });
