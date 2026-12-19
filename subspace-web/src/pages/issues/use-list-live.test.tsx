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

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenCalledWith({ queryKey: issueKeys.counts });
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
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: issueKeys.lists });
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: issueKeys.counts });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: issueKeys.lists,
        refetchType: "none",
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: issueKeys.counts,
        refetchType: "none",
      });
    });
  });
});
