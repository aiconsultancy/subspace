import type { ApiClient } from "@/lib/api/client.ts";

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
