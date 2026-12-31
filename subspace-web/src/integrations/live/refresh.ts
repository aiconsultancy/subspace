import { hashKey } from "@tanstack/react-query";

import type { QueryClient, QueryKey } from "@tanstack/react-query";

/** The longest a change waits for the read that shows it. */
export const burstMs = 1000;

interface Refresh {
  readonly queryKey: QueryKey;
  /** Leaves out the reads whose keys only start with `queryKey`. */
  readonly exact?: boolean;
}

/** The reads each client did less than `burstMs` ago, and whether to do them again. */
const recent = new WeakMap<QueryClient, Map<string, { again: boolean }>>();

/**
 * Reads what is under `queryKey` again after a live event. The first event
 * reads at once. Those within `burstMs` of a read share one more, whichever
 * component asks, and even when the page that asked has gone by then.
 */
export function refreshReads(client: QueryClient, refresh: Refresh) {
  const bursts = recent.get(client) ?? new Map<string, { again: boolean }>();
  const id = hashKey([refresh.queryKey, refresh.exact === true]);
  const running = bursts.get(id);

  recent.set(client, bursts);

  if (running) {
    running.again = true;

    return;
  }

  const burst = { again: false };

  const read = () => {
    burst.again = false;
    // On a page that was left, a read from before the change must not finish
    // and count as fresh.
    void client.cancelQueries({
      ...refresh,
      type: "inactive",
      predicate: ({ state }) => state.data !== undefined,
    });
    void client.invalidateQueries(refresh);
    setTimeout(() => {
      if (burst.again) read();
      else bursts.delete(id);
    }, burstMs);
  };

  bursts.set(id, burst);
  // One write can send several events at once.
  queueMicrotask(read);
}
