import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { identityKeys } from "@/integrations/identity/keys.ts";
import { initiativeArchiveKey } from "@/integrations/initiatives/page-keys.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { burstMs } from "@/integrations/live/refresh.ts";
import { projectReads } from "@/integrations/projects/read-keys.ts";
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

  it("read each directory at once and once more for a burst of changes", async () => {
    const { queryClient, show, stream } = await openSession();

    vi.useFakeTimers();

    const lists = [
      identityKeys.all,
      projectReads.directory,
      initiativeArchiveKey,
    ].map((queryKey) => {
      const queryFn = vi.fn<() => string[]>().mockReturnValue([]);

      queryClient.setQueryData(queryKey, []);
      show(
        new QueryObserver(queryClient, {
          queryKey,
          queryFn,
          staleTime: Infinity,
        }),
      );

      return queryFn;
    });

    for (let change = 0; change < 4; change += 1) {
      stream.directoryChanged();
      await vi.advanceTimersByTimeAsync(burstMs / 10);
    }

    await vi.advanceTimersByTimeAsync(burstMs * 5);
    expect(lists.map(({ mock }) => mock.calls.length)).toStrictEqual([2, 2, 2]);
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

  it("mark the changed decision's own reads stale by either name, and no other decision's", async () => {
    const { queryClient, stream } = await openSession();
    const id = "abcdef00-0000-4000-8000-000000000042";

    const reads = [
      decisionKeys.detail(id),
      decisionKeys.detail("D-00042-PLAT"),
      decisionKeys.revisions(id),
      decisionKeys.comments(id),
      decisionKeys.detail("D-00041-PLAT"),
      decisionKeys.comments("abcdef00-0000-4000-8000-000000000041"),
    ];

    const stale = () =>
      reads.map(
        (queryKey) => queryClient.getQueryState(queryKey)?.isInvalidated,
      );

    for (const queryKey of reads) queryClient.setQueryData(queryKey, "cached");

    stream.decisionChanged(id, "D-00042-PLAT", "comment.created");
    expect(stale()).toStrictEqual([false, false, false, true, false, false]);
    stream.decisionChanged(id, "D-00042-PLAT");
    expect(stale()).toStrictEqual([true, true, true, true, false, false]);
    stream.decisionChanged(id);
    expect(stale()).toStrictEqual([true, true, true, true, true, false]);
    stream.decisionChanged();
    expect(stale()).toStrictEqual(reads.map(() => true));
  });

  it("read issues and decisions again after a reconnection, and no project's workflow", async () => {
    const { queryClient, show, stream } = await openSession();

    const shown = [
      issueKeys.detail("PLAT-31"),
      decisionKeys.comments("decision-1"),
      issueKeys.workflow("PLAT"),
    ].map((queryKey) => {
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
    });

    stream.reconnect();
    await vi.waitFor(() => {
      expect(shown[0]).toHaveBeenCalledTimes(1);
      expect(shown[1]).toHaveBeenCalledTimes(1);
    });
    expect(shown[2]).not.toHaveBeenCalled();
  });
});
