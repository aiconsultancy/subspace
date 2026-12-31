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
    const keys = spy.mock.calls
      .filter(([filter]) => filter?.refetchType !== "none")
      .map(([filter]) => filter?.queryKey)
      .filter((key) => key?.[0] === "issues");

    expect(keys).toStrictEqual([
      issueKeys.lists,
      issueKeys.allTrackers,
      issueKeys.counts,
    ]);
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
});
