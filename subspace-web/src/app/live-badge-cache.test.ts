import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { statusInterval } from "@/integrations/channels/queries.ts";
import { notificationKeys } from "@/integrations/notifications/keys.ts";

import { applyBadge } from "./live-badges.ts";

describe("live badge cache", () => {
  it.each(
    [
      channelKeys.counts,
      channelKeys.statuses("a"),
      notificationKeys.list({}, false),
    ].map((queryKey) => ({ queryKey })),
  )("discards the older first response for $queryKey", async ({ queryKey }) => {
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
    const readAt = Date.now();
    const checkedAt = new Date(readAt - 150_000).toISOString();

    const due = (freshness: "current" | "unverified") =>
      statusInterval([{ checkedAt, freshness }], 120_000, readAt);

    vi.useFakeTimers({ now: readAt });

    try {
      expect(due("current")).toBe(30_000);
      expect(due("unverified")).toBe(120_000);

      // A render at any later moment must not postpone either read.
      vi.setSystemTime(readAt + 25_000);
      expect(due("current")).toBe(5000);
      expect(due("unverified")).toBe(95_000);

      vi.setSystemTime(readAt + 31_000);
      expect(due("current")).toBe(1000);
    } finally {
      vi.useRealTimers();
    }
  });
});
