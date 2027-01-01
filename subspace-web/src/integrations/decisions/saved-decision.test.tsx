import { useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { server } from "@/test/msw-server.ts";
import { createPageServices } from "@/test/services.ts";

import { useChangeDecisionStatus } from "./mutations.ts";
import { decisionQuery } from "./queries.ts";

import type { ReactNode } from "react";

const key = "D-00042-PLAT";
const path = `*/api/v1/decisions/${key}`;

/** An open proposal, every status it has shown, and the ends of its later reads, the first of them under way. */
async function openProposal() {
  const services = await createPageServices();
  const { api, queryClient } = services;
  const query = decisionQuery(api, key);
  const proposal = await queryClient.query(query);
  const saved = { ...proposal, status: "accepted" as const, version: 99 };
  const reads: (() => void)[] = [];
  const shown: string[] = [];
  let stored = proposal;

  server.use(
    http.get(path, async () => {
      const answer = HttpResponse.json(stored);
      const { promise, resolve } = Promise.withResolvers<undefined>();

      reads.push(() => {
        resolve(undefined);
      });
      await promise;

      return answer;
    }),
    http.put(`${path}/status`, () => {
      stored = saved;

      return HttpResponse.json(saved);
    }),
  );

  const { result } = renderHook(
    () => {
      const { status } = useQuery(query).data ?? proposal;

      if (status !== shown.at(-1)) shown.push(status);

      return useChangeDecisionStatus(key);
    },
    {
      wrapper: ({ children }: { readonly children: ReactNode }) => (
        <AppProviders services={services}>{children}</AppProviders>
      ),
    },
  );

  void queryClient.refetchQueries({ queryKey: query.queryKey });
  await waitFor(() => {
    expect(reads).toHaveLength(1);
  });

  return {
    proposal,
    queryClient,
    reads,
    shown,
    writes: result,
  };
}

describe("a decision that is answered while an older read of it is under way", () => {
  it("keeps the answer on screen", async () => {
    const { proposal, queryClient, reads, shown, writes } =
      await openProposal();

    await act(async () =>
      writes.current.mutateAsync({
        status: "accepted",
        version: proposal.version,
      }),
    );
    await waitFor(() => {
      expect(shown).toStrictEqual(["proposed", "accepted"]);
    });

    // The older read ends first, and the one that the save asked for after it.
    reads[0]?.();
    await waitFor(() => {
      expect(reads).toHaveLength(2);
    });
    reads[1]?.();
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(shown).toStrictEqual(["proposed", "accepted"]);
  });
});
