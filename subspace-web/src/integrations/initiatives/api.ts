import type { ApiClient } from "@/lib/api/client.ts";
import type {
  DailyUpdatePage,
  DailyUpdateQuery,
  Initiative,
  InitiativeQuery,
} from "./types.ts";

/** How many daily updates a page reads at a time. */
export const dailyUpdatesPageSize = 10;

async function collect(
  api: ApiClient,
  cursor: string | undefined,
  found: readonly Initiative[],
): Promise<readonly Initiative[]> {
  const query: InitiativeQuery = { limit: "200" };

  if (cursor !== undefined) query.cursor = cursor;

  const page = await api.unwrap(
    api.client.GET("/api/v1/initiatives", { params: { query } }),
  );

  const all = [...found, ...page.items];

  return page.nextCursor === null ? all : collect(api, page.nextCursor, all);
}

/** Every initiative the person can read, every page. */
export async function fetchInitiatives(api: ApiClient) {
  return collect(api, undefined, []);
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
