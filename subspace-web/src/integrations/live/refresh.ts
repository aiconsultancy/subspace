import { CancelledError, focusManager } from "@tanstack/react-query";

import type {
  Query,
  QueryClient,
  QueryExecuteOptions,
  QueryFilters,
  QueryKey,
} from "@tanstack/react-query";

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

/** One map from a reset of the access or session to the next. */
function refreshesOf(client: QueryClient) {
  const known = byClient.get(client);

  if (known) return known;

  const refreshes: Refreshes = new Map();

  byClient.set(client, refreshes);

  return refreshes;
}

/** Reads that were under way when an event came: what they answer can predate it. */
const overtaken = new WeakSet<Promise<unknown>>();

/**
 * Whether a refresh reads the query now. A hidden tab reads only what has the
 * meta `live`, the counts. The rest is read when the tab is seen again, as
 * the query client then reads all that is stale.
 */
const reads = (query: Query) =>
  query.isActive() &&
  (focusManager.isFocused() || query.meta?.["live"] === true);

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

  if (!refresh.again || !reads(query)) {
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
 * more read, whoever asks for it. A query that nothing shows, or that is in a
 * hidden tab, is only marked stale, for its next visit.
 */
export function refreshReads(client: QueryClient, filters: QueryFilters) {
  const refreshes = refreshesOf(client);

  for (const query of client.getQueryCache().findAll(filters)) {
    query.invalidate();

    if (query.promise) overtaken.add(query.promise);

    const waiting = refreshes.get(query);

    if (waiting) {
      waiting.again = true;
    } else if (reads(query) || query.promise) {
      const refresh = { again: true };

      refreshes.set(query, refresh);
      void refreshNext(refreshes, query, refresh);
    }
  }
}

/**
 * Reads for somebody who keeps the answer, such as a form: never from the
 * cache. A read that an event overtakes goes on for the page that shows it,
 * but is not the answer here: that comes from the one after it, or from the
 * last of `tries` when the changes do not stop. A reset of the access or
 * session ends the call, as the next answer can be another person's.
 */
export async function readLatest<Data, Key extends QueryKey>(
  client: QueryClient,
  options: QueryExecuteOptions<Data, Error, Data, Data, Key>,
  tries = 3,
): Promise<Data> {
  const { queryKey } = options;
  const session = refreshesOf(client);
  const answer = client.query({ ...options, staleTime: 0 });
  const read = client.getQueryCache().find({ queryKey, exact: true })?.promise;

  await Promise.allSettled([answer]);

  if (refreshesOf(client) !== session) throw new CancelledError();

  return tries > 1 && read && overtaken.has(read)
    ? readLatest(client, options, tries - 1)
    : answer;
}

interface Versioned {
  readonly version: number;
}

/**
 * Shows a saved record, unless a newer version was read meanwhile. A read that
 * is under way may have the record from before the save: it is dropped, and the
 * record is read again, for what somebody else changed since.
 */
export function showSaved(
  client: QueryClient,
  queryKey: QueryKey,
  saved: Versioned,
) {
  const filters = { queryKey, exact: true };
  const reading = client.isFetching(filters) > 0;

  void client.cancelQueries(filters);
  client.setQueryData<Versioned>(queryKey, (current) =>
    current && current.version > saved.version ? current : saved,
  );

  if (reading) refreshReads(client, filters);
}

/** Forgets the refreshes that wait, when what they would read is forgotten too. */
export function dropRefreshes(client: QueryClient) {
  const refreshes = byClient.get(client);

  for (const { timer } of refreshes?.values() ?? []) clearTimeout(timer);

  refreshes?.clear();
  byClient.delete(client);
}
