import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { UserChoice, UserQuery } from "./types.ts";

/** Everyone `GET /users` lists for `query` (people and agents), every page up to the cap. */
export async function fetchUsers(
  api: ApiClient,
  query: UserQuery,
): Promise<readonly UserChoice[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/users", {
        params: { query: { ...query, ...page } },
      }),
    ),
  );

  return items;
}

/** One page of the access view: at most this many waiting people. */
export const pendingAccessPageSize = 50;

export interface PendingAccess {
  /** People waiting for an initiative on the first page, not counting yourself. */
  readonly count: number;
  /** More than one page waits: show "<count>+". */
  readonly more: boolean;
}

/** People who belong to no initiative yet, for the People badge. */
export async function fetchPendingAccess(
  api: ApiClient,
  selfId: string,
): Promise<PendingAccess> {
  const page = await api.unwrap(
    api.client.GET("/api/v1/users", {
      params: {
        query: {
          view: "initiativeAccess",
          membership: "none",
          limit: String(pendingAccessPageSize),
        },
      },
    }),
  );

  return {
    count: page.items.filter((person) => person.id !== selfId).length,
    more: page.nextCursor !== null,
  };
}
