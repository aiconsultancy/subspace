import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { burstMs } from "@/integrations/live/refresh.ts";
import { openSession } from "@/test/live-session.ts";

describe("the shared reads", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("forget a refresh that waits when access is reset", async () => {
    const { accessResets, queryClient, show, stream } = await openSession();
    const queryFn = vi.fn<() => string[]>().mockReturnValue([]);

    vi.useFakeTimers();
    queryClient.setQueryData(decisionKeys.lists, []);
    show(
      new QueryObserver(queryClient, {
        queryKey: decisionKeys.lists,
        queryFn,
        staleTime: Infinity,
      }),
    );

    stream.decisionChanged();
    await vi.advanceTimersByTimeAsync(0);
    stream.decisionChanged();
    accessResets.run();
    await vi.advanceTimersByTimeAsync(burstMs * 2);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it("mark the issue lists that no page shows stale, and read none", async () => {
    const { queryClient, stream } = await openSession();

    const lists = [issueKeys.lists, issueKeys.allTrackers, issueKeys.counts];

    for (const queryKey of lists) queryClient.setQueryData(queryKey, []);
    stream.change("PLAT", "issue-1", "PLAT-1");

    expect(
      lists.map((queryKey) => queryClient.getQueryState(queryKey)),
    ).toMatchObject(
      lists.map(() => ({ isInvalidated: true, fetchStatus: "idle" })),
    );
  });

  it("read an issue again after a reconnection, and no project's workflow", async () => {
    const { queryClient, show, stream } = await openSession();

    const shown = [issueKeys.detail("PLAT-31"), issueKeys.workflow("PLAT")].map(
      (queryKey) => {
        const queryFn = vi.fn<() => string>().mockReturnValue("new");

        queryClient.setQueryData(queryKey, "cached");
        show(
          new QueryObserver(queryClient, {
            queryKey,
            queryFn,
            staleTime: Infinity,
          }),
        );

        return queryFn;
      },
    );

    stream.reconnect();
    await vi.waitFor(() => {
      expect(shown[0]).toHaveBeenCalledTimes(1);
    });
    expect(shown[1]).not.toHaveBeenCalled();
  });
});
