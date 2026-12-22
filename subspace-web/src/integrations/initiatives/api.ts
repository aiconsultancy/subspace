import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type {
  DailyUpdatePage,
  DailyUpdateQuery,
  Initiative,
  InitiativeDetail,
} from "./types.ts";

/** How many daily updates a page reads at a time. */
export const dailyUpdatesPageSize = 10;

/** Every initiative the person can read, every page up to the cap. */
export async function fetchInitiatives(
  api: ApiClient,
  includeArchived = false,
): Promise<readonly Initiative[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/initiatives", {
        params: {
          query: includeArchived ? { ...page, includeArchived: "true" } : page,
        },
      }),
    ),
  );

  return items;
}

export async function fetchInitiative(
  api: ApiClient,
  id: string,
): Promise<InitiativeDetail> {
  return api.unwrap(
    api.client.GET("/api/v1/initiatives/{id}", { params: { path: { id } } }),
  );
}

/**
 * One page of an initiative's daily briefings, newest report date first;
 * `before` is the previous page's `nextBefore`.
 */
export async function fetchDailyUpdates(
  api: ApiClient,
  initiativeId: string,
  before: string | null,
): Promise<DailyUpdatePage> {
  const query: DailyUpdateQuery = { limit: String(dailyUpdatesPageSize) };

  if (before !== null) query.before = before;

  return api.unwrap(
    api.client.GET("/api/v1/initiatives/{id}/daily-updates", {
      params: { path: { id: initiativeId }, query },
    }),
  );
}
