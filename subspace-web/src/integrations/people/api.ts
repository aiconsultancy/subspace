import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { UserChoice, UserQuery } from "./types.ts";

/** Everyone `GET /users` lists for `query` (people and agents), every page up to the cap. */
export async function fetchUsers(
  api: ApiClient,
  query: UserQuery,
): Promise<readonly UserChoice[]> {
  const batch = await fetchUserBatch(api, query);

  return batch.items;
}

/** Continue the access directory after a full batch without raising the shared page cap. */
export async function fetchUserBatch(
  api: ApiClient,
  query: UserQuery,
  cursor?: string,
) {
  const { items, last } = await collectPages(
    async (page) =>
      api.unwrap(
        api.client.GET("/api/v1/users", {
          params: { query: { ...query, ...page } },
        }),
      ),
    cursor === undefined ? {} : { cursor },
  );

  return { items, nextCursor: last.nextCursor };
}

/** One page of the access view: at most this many waiting people. */
export const pendingAccessPageSize = 50;

export interface PendingAccess {
  /** People waiting for an initiative on the first page, not counting yourself. */
  readonly people: readonly UserChoice[];
  /** More than one page waits: show their number as "<count>+". */
  readonly more: boolean;
}

/** People who belong to no initiative yet, for the People badge and Needs you. */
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
    people: page.items.filter((person) => person.id !== selfId),
    more: page.nextCursor !== null,
  };
}
