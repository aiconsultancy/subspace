import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { UserChoice, UserQuery } from "./types.ts";

/** What `GET /users` lists for a query, up to the page cap. */
export interface UserBatch {
  readonly items: readonly UserChoice[];
  /** Where the list goes on, when the cap cut it off. */
  readonly nextCursor: string | null;
}

/** The people and agents that `GET /users` lists for `query`, from `cursor` or the start. */
export async function fetchUserBatch(
  api: ApiClient,
  query: UserQuery,
  cursor?: string,
): Promise<UserBatch> {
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

/** People who belong to no initiative yet, for the Admin badge and Needs you. */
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
