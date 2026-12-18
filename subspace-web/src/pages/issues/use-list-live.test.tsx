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
});
