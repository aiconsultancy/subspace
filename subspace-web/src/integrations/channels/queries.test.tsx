import { act, renderHook } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { statusOf } from "@/test/channels.ts";
import { countRequests, liveTestTransport } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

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
      expect(due("current")).toBe(35_000);
      expect(due("unverified")).toBe(120_000);

      // A render at any later moment must not postpone either read.
      vi.setSystemTime(readAt + 25_000);
      expect(due("current")).toBe(10_000);
      expect(due("unverified")).toBe(95_000);

      vi.setSystemTime(readAt + 36_000);
      expect(due("current")).toBe(1000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("soon checks again a lease that has ended by the local clock but still reads as current", () => {
    const readAt = Date.now();
    const checkedAt = new Date(readAt - 180_000).toISOString();

    vi.useFakeTimers({ now: readAt });
    expect(
      statusInterval([{ checkedAt, freshness: "current" }], 120_000, readAt),
    ).toBe(15_000);
  });

  it.each([
    ["ahead", -600_000],
    ["behind", 600_000],
  ])(
    "checks a lease again after its length when the local clock is far %s",
    (_case, skewMs) => {
      const readAt = Date.now();
      const checkedAt = new Date(readAt + skewMs).toISOString();

      vi.useFakeTimers({ now: readAt });
      expect(
        statusInterval([{ checkedAt, freshness: "current" }], Infinity, readAt),
      ).toBe(185_000);
    },
  );

  // A lease ends three minutes after the officer's last check. The read waits five seconds more.
  it("reads a fleet again only when a lease ends, whatever renders in between", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const checked = Date.now() - 30_000;
    const checkedAt = new Date(checked).toISOString();
    const path = `/api/v1/fleets/${exampleFleet.id}/channel-statuses`;

    server.use(
      http.get(`*${path}`, () =>
        HttpResponse.json({
          items: [statusOf({ checkedAt })],
        }),
      ),
    );

    const read = countRequests(server.events, path);

    const live = liveTestTransport(true);
    const services = createTestServices({ transport: live.transport });

    await signInAs(services);
    services.live.watch(["PLAT"]);
    onTestFinished(services.live.start());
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

    const due = checked + 185_000;

    const advanceTo = (time: number) => {
      act(() => {
        vi.advanceTimersByTime(time - Date.now());
      });
    };

    // So late that a timer started again by the render would miss the deadline.
    advanceTo(due - 10_000);
    rerender();
    advanceTo(due - 1000);
    expect(services.queryClient.isFetching()).toBe(0);
    expect(read()).toBe(1);
    advanceTo(due + 1000);
    await vi.waitFor(() => expect(read()).toBe(2));
  });
});
