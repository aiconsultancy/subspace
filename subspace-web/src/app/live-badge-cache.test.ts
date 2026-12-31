import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { statusInterval } from "@/integrations/channels/queries.ts";
import { burstMs } from "@/integrations/live/refresh.ts";
import { notificationKeys } from "@/integrations/notifications/keys.ts";

import { applyBadge } from "./live-badges.ts";

describe("live badge cache", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(
    [
      channelKeys.counts,
      channelKeys.statuses("a"),
      notificationKeys.list({}, false),
    ].map((queryKey) => ({ queryKey })),
  )("replaces the older first response for $queryKey", async ({ queryKey }) => {
    const client = new QueryClient();
    const old = Promise.withResolvers<string>();

    const queryFn = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue("fresh");

    const observer = new QueryObserver(client, { queryKey, queryFn });
    const stop = observer.subscribe(() => {});

    applyBadge(client, {
      type: "channelStatusChanged",
      data: { fleetId: "a", count: 1 },
    });
    applyBadge(client, {
      type: "notificationsChanged",
      data: { total: 1, groups: [] },
    });
    old.resolve("stale");
    await vi.waitFor(() => expect(client.getQueryData(queryKey)).toBe("fresh"));
    stop();
    client.clear();
  });

  it("lets a slow read of a fleet finish while its officers keep reporting", async () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const queryKey = channelKeys.statuses("a");
    const slow = Promise.withResolvers<string>();

    const queryFn = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue("fresh");

    client.setQueryData(queryKey, "cached");

    const stop = new QueryObserver(client, {
      queryKey,
      queryFn,
      staleTime: Infinity,
    }).subscribe(() => {});

    for (let report = 0; report < 4; report += 1) {
      applyBadge(client, {
        type: "channelStatusChanged",
        data: { fleetId: "a", count: report },
      });
      await vi.advanceTimersByTimeAsync(burstMs);
    }

    expect(queryFn).toHaveBeenCalledTimes(1);
    slow.resolve("older");
    await vi.advanceTimersByTimeAsync(burstMs * 5);
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(queryKey)).toBe("fresh");
    stop();
    client.clear();
  });

  it("keeps a newer full fleet read ahead of an older directory when another fleet changes", () => {
    const client = new QueryClient();

    const updatedAt = Date.now() - 10;

    client.setQueryData(
      channelKeys.counts,
      [
        { fleetId: "a", count: 1 },
        { fleetId: "b", count: 3 },
      ],
      { updatedAt },
    );
    client.setQueryData(channelKeys.statuses("b"), [], {
      updatedAt: updatedAt + 5,
    });
    applyBadge(client, {
      type: "channelStatusChanged",
      data: { fleetId: "a", count: 0 },
    });
    expect(client.getQueryState(channelKeys.counts)).toMatchObject({
      dataUpdatedAt: updatedAt,
      isInvalidated: true,
    });
    client.clear();
  });

  it("keeps the last full read time when one fleet sends updates", () => {
    const client = new QueryClient();
    const updatedAt = Date.now() - 60_000;

    client.setQueryData(channelKeys.counts, [{ fleetId: "a", count: 1 }], {
      updatedAt,
    });
    applyBadge(client, {
      type: "channelStatusChanged",
      data: { fleetId: "a", count: 0 },
    });
    expect(client.getQueryState(channelKeys.counts)).toMatchObject({
      dataUpdatedAt: updatedAt,
      data: [{ fleetId: "a", count: 0 }],
    });
    client.clear();
  });

  it("checks a silent officer's lease before the normal reconciliation", () => {
    const checkedAt = new Date(Date.now() - 150_000).toISOString();

    expect(
      statusInterval([{ checkedAt, freshness: "current" }], 120_000),
    ).toBeLessThanOrEqual(30_000);
    expect(
      statusInterval([{ checkedAt, freshness: "unverified" }], 120_000),
    ).toBe(120_000);
  });
});
