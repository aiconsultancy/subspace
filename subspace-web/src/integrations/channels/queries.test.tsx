import { act, renderHook } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { statusOf } from "@/test/channels.ts";
import { statusesPath } from "@/test/fleet-requests.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

import { statusInterval, useChannelStatuses } from "./queries.ts";

describe("fleet status reads", () => {
  afterEach(() => {
    vi.useRealTimers();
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

  it("reads a fleet again two minutes after the last read, whatever renders in between", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const checkedAt = new Date(Date.now() - 30_000).toISOString();

    server.use(
      http.get(statusesPath(exampleFleet.id), () =>
        HttpResponse.json({
          items: [statusOf({ checkedAt })],
        }),
      ),
    );

    const read = countRequests(
      server.events,
      `/api/v1/fleets/${exampleFleet.id}/channel-statuses`,
    );

    const { services } = await renderLive("/issues/mine", {
      api: "organisation",
      badges: true,
    });

    // The faked interval stops Testing Library's own waitFor.
    await vi.waitFor(() => expect(services.live.hasBadges()).toBe(true));

    const { result, rerender } = renderHook(
      () => useChannelStatuses([exampleFleet.id], 60_000),
      {
        wrapper: ({ children }) => (
          <AppProviders services={services}>{children}</AppProviders>
        ),
      },
    );

    await vi.waitFor(() =>
      expect(result.current.get(exampleFleet.id)?.items).toHaveLength(1),
    );
    expect(read()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(70_000);
    });
    rerender();
    act(() => {
      vi.advanceTimersByTime(49_000);
    });
    expect(read()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    await vi.waitFor(() => expect(read()).toBe(2));
  });
});
