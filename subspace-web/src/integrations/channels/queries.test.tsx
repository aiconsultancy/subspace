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

  // Each lease ends three minutes after the officer's last check.
  it.each([
    { case: "two minutes after the last read", checked: 30_000, due: 120_000 },
    { case: "when a lease ends sooner", checked: 90_000, due: 90_000 },
  ])("reads a fleet again $case, whatever renders in between", async (t) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const checkedAt = new Date(Date.now() - t.checked).toISOString();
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

    const pass = (ms: number) => {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    };

    // So late that a timer started again by the render would miss the deadline.
    pass(t.due - 10_000);
    rerender();
    pass(9000);
    expect(services.queryClient.isFetching()).toBe(0);
    expect(read()).toBe(1);
    pass(2000);
    await vi.waitFor(() => expect(read()).toBe(2));
  });
});
