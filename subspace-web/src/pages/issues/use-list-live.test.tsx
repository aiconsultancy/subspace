import { QueryObserver } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { openSession } from "@/test/live-session.ts";
import { renderWithProviders } from "@/test/render.tsx";

import { useListLive } from "./use-list-live.ts";

import type { QueryKey } from "@tanstack/react-query";

const listReads = [issueKeys.lists, issueKeys.allTrackers, issueKeys.counts];

function Harness() {
  useListLive(["PLAT"], () => {});

  return null;
}

describe("useListLive", () => {
  it("reads the rows, trackers and counts once for changes that arrive together", async () => {
    const { show, stream, ...services } = await openSession();
    const { queryClient } = services;
    const reads: QueryKey[] = [];

    for (const queryKey of listReads) {
      queryClient.setQueryData(queryKey, []);
      show(
        new QueryObserver(queryClient, {
          queryKey,
          queryFn: () => {
            reads.push(queryKey);

            return [];
          },
        }),
      );
    }

    renderWithProviders(<Harness />, services);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    reads.length = 0;

    for (let i = 0; i < 10; i++)
      stream.change("PLAT", `issue-${i}`, `PLAT-${i}`);

    await waitFor(() => {
      expect(reads).not.toHaveLength(0);
    });
    expect(reads).toStrictEqual(listReads);
  });
});
