import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { burstMs } from "@/integrations/live/refresh.ts";
import { liveTestTransport } from "@/test/live-transport.ts";
import { createTestServices } from "@/test/services.ts";

describe("the shared reads", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("forget a refresh that waits when access is reset", async () => {
    vi.useFakeTimers();
    const live = liveTestTransport();

    const {
      accessResets,
      live: updates,
      queryClient,
    } = createTestServices({ transport: live.transport });

    const queryFn = vi.fn<() => string[]>().mockReturnValue([]);

    queryClient.setQueryData(decisionKeys.lists, []);

    const leave = new QueryObserver(queryClient, {
      queryKey: decisionKeys.lists,
      queryFn,
      staleTime: Infinity,
    }).subscribe(() => {});

    const stop = updates.start();
    const unwatch = updates.watch(["PLAT"]);

    await vi.waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    await vi.advanceTimersByTimeAsync(burstMs * 2);
    queryFn.mockClear();

    live.decisionChanged();
    await vi.advanceTimersByTimeAsync(0);
    live.decisionChanged();
    accessResets.run();
    await vi.advanceTimersByTimeAsync(burstMs * 2);
    expect(queryFn).toHaveBeenCalledTimes(1);

    leave();
    unwatch();
    stop();
  });
});
