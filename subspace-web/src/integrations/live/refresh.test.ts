import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { burstMs, refreshReads } from "./refresh.ts";

const queryKey = ["list"];

/** A read on screen, and how often it ran. */
function openList(
  queryFn = vi.fn<() => Promise<string>>().mockResolvedValue("rows"),
) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000 } },
  });

  client.setQueryData(queryKey, "rows");

  const observer = new QueryObserver(client, { queryKey, queryFn });

  return { client, queryFn, leave: observer.subscribe(() => {}) };
}

describe("refreshReads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads at once, and once more for all that changes within a second", async () => {
    const { client, queryFn, leave } = openList();

    for (let change = 0; change < 10; change += 1) {
      refreshReads(client, { queryKey });
      // The first of them is read before the second arrives.
      await vi.advanceTimersByTimeAsync(burstMs / 20);
      expect(queryFn).toHaveBeenCalledTimes(1);
    }

    await vi.advanceTimersByTimeAsync(burstMs / 2);
    expect(queryFn).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(burstMs * 5);
    expect(queryFn).toHaveBeenCalledTimes(2);

    refreshReads(client, { queryKey });
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(3);
    leave();
  });

  it("reads once for events that arrive together", async () => {
    const { client, queryFn, leave } = openList();

    for (let change = 0; change < 10; change += 1)
      refreshReads(client, { queryKey });

    await vi.advanceTimersByTimeAsync(burstMs * 5);
    expect(queryFn).toHaveBeenCalledTimes(1);
    leave();
  });

  it("leaves nothing out of date as fresh when the page has gone", async () => {
    const slow = Promise.withResolvers<string>();

    const { client, leave } = openList(
      vi.fn<() => Promise<string>>().mockReturnValue(slow.promise),
    );

    refreshReads(client, { queryKey });
    await vi.advanceTimersByTimeAsync(0);
    // This change comes after the read began, and the page closes before the next.
    refreshReads(client, { queryKey });
    leave();
    await vi.advanceTimersByTimeAsync(burstMs);
    slow.resolve("rows from before the change");
    await vi.advanceTimersByTimeAsync(0);

    expect(client.getQueryState(queryKey)).toMatchObject({
      data: "rows",
      isInvalidated: true,
      fetchStatus: "idle",
    });
  });
});
