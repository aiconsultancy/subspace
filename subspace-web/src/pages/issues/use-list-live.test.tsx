import { waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { liveTestTransport } from "@/test/live-transport.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";

import { useListLive } from "./use-list-live.ts";

function Harness() {
  useListLive(["PLAT"], () => {});

  return null;
}

describe("useListLive", () => {
  it("coalesces a rapid burst of SSE events into a single batched invalidation", async () => {
    const live = liveTestTransport();
    const services = createTestServices({ transport: live.transport });
    const spy = vi.spyOn(services.queryClient, "invalidateQueries");

    services.live.start();
    renderWithProviders(<Harness />, services);

    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    for (let i = 0; i < 10; i++) {
      live.change("PLAT", `issue-${i}`, `PLAT-${i}`);
    }

    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith({ queryKey: issueKeys.lists });
    });

    // Count only invalidations that can fetch active issue lists.
    const keys = spy.mock.calls.map(([filter]) => filter?.queryKey);

    for (const prefix of [
      issueKeys.lists,
      issueKeys.counts,
      issueKeys.allTrackers,
    ])
      expect(keys.filter((key) => key === prefix)).toHaveLength(1);

    expect(spy).toHaveBeenCalledWith({ queryKey: issueKeys.allTrackers });
    expect(spy).toHaveBeenCalledWith({ queryKey: issueKeys.counts });
  });

  it("marks inactive lists stale while another page keeps the stream open", async () => {
    const live = liveTestTransport();

    const { queryClient, live: stream } = createTestServices({
      transport: live.transport,
    });

    const stop = stream.start();
    const leave = stream.watch(["PLAT"]);

    try {
      await waitFor(() => {
        expect(live.watched()).toContain("PLAT");
      });
      const lists = [issueKeys.lists, issueKeys.counts, issueKeys.allTrackers];

      for (const queryKey of lists) queryClient.setQueryData(queryKey, []);
      live.change("PLAT", "issue-1", "PLAT-1");

      for (const queryKey of lists)
        expect(queryClient.getQueryState(queryKey)).toMatchObject({
          isInvalidated: true,
          fetchStatus: "idle",
        });
    } finally {
      leave();
      stop();
    }
  });

  it("cancels in-flight refetches and marks queries stale when unmounted with pending cooldown changes", async () => {
    const live = liveTestTransport();
    const services = createTestServices({ transport: live.transport });
    const cancelSpy = vi.spyOn(services.queryClient, "cancelQueries");
    const invalidateSpy = vi.spyOn(services.queryClient, "invalidateQueries");

    services.live.start();
    const { unmount } = renderWithProviders(<Harness />, services);

    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    // Trigger leading invalidation and enter the cooldown window.
    live.change("PLAT", "issue-1", "PLAT-1");

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.lists });
    });

    // Second event arrives during cooldown (marks dirty), then component unmounts.
    live.change("PLAT", "issue-2", "PLAT-2");
    unmount();

    await waitFor(() => {
      for (const queryKey of [
        issueKeys.lists,
        issueKeys.allTrackers,
        issueKeys.counts,
      ]) {
        expect(cancelSpy).toHaveBeenCalledWith({ queryKey });
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey,
          refetchType: "none",
        });
      }
    });
  });
});
