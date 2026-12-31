import { waitFor } from "@testing-library/react";
import { QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { liveTestTransport } from "@/test/live-transport.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";

import { useListLive } from "./use-list-live.ts";

import type { QueryKey } from "@tanstack/react-query";

const listReads = [issueKeys.lists, issueKeys.allTrackers, issueKeys.counts];

function Harness() {
  useListLive(["PLAT"], () => {});

  return null;
}

describe("useListLive", () => {
  it("reads the rows, trackers and counts once for changes that arrive together", async () => {
    const live = liveTestTransport();
    const services = createTestServices({ transport: live.transport });
    const reads: QueryKey[] = [];

    const leave = listReads.map((queryKey) => {
      services.queryClient.setQueryData(queryKey, []);

      return new QueryObserver(services.queryClient, {
        queryKey,
        queryFn: () => {
          reads.push(queryKey);

          return [];
        },
      }).subscribe(() => {});
    });

    services.live.start();
    renderWithProviders(<Harness />, services);
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    });
    reads.length = 0;

    for (let i = 0; i < 10; i++) live.change("PLAT", `issue-${i}`, `PLAT-${i}`);

    await waitFor(() => {
      expect(reads).not.toHaveLength(0);
    });
    expect(reads).toStrictEqual(listReads);

    for (const stop of leave) stop();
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

      for (const queryKey of listReads) queryClient.setQueryData(queryKey, []);
      live.change("PLAT", "issue-1", "PLAT-1");

      for (const queryKey of listReads)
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
