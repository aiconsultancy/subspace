import type { Query, QueryClient, QueryFilters } from "@tanstack/react-query";

/** The least time between two refreshes of one query. */
export const burstMs = 1000;

interface Refresh {
  /** An event came after the last refresh began. */
  again: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

type Refreshes = Map<Query, Refresh>;

/** The queries of each client that wait for a refresh, or had one less than `burstMs` ago. */
const byClient = new WeakMap<QueryClient, Refreshes>();

async function refreshNext(
  refreshes: Refreshes,
  query: Query,
  refresh: Refresh,
): Promise<void> {
  // A turn later at least, as one write can send several events. A read that
  // is under way can predate the event: it finishes, and another follows.
  await Promise.allSettled([query.promise]);

  if (refreshes.get(query) !== refresh) return;

  if (query.promise) {
    await refreshNext(refreshes, query, refresh);

    return;
  }

  // The read that finished has cleared the mark.
  if (refresh.again) query.invalidate();

  if (!refresh.again || !query.isActive()) {
    refreshes.delete(query);

    return;
  }

  refresh.again = false;
  // The query itself holds a failure, for what shows it.
  void Promise.allSettled([query.fetch()]);
  refresh.timer = setTimeout(
    () => void refreshNext(refreshes, query, refresh),
    burstMs,
  );
}

/**
 * Reads the matching queries again after a live event: at once, or when the
 * read that is under way has finished. All events within `burstMs` share one
 * more read, whoever asks for it. A query that nothing shows is only marked
 * stale, for its next visit.
 */
export function refreshReads(client: QueryClient, filters: QueryFilters) {
  const refreshes: Refreshes = byClient.get(client) ?? new Map();

  byClient.set(client, refreshes);

  for (const query of client.getQueryCache().findAll(filters)) {
    query.invalidate();
    const waiting = refreshes.get(query);

    if (waiting) {
      waiting.again = true;
    } else if (query.isActive() || query.promise) {
      const refresh = { again: true };

      refreshes.set(query, refresh);
      void refreshNext(refreshes, query, refresh);
    }
  }
}

/** Forgets the refreshes that wait, when what they would read is forgotten too. */
export function dropRefreshes(client: QueryClient) {
  const refreshes = byClient.get(client);

  for (const { timer } of refreshes?.values() ?? []) clearTimeout(timer);

  refreshes?.clear();
}
