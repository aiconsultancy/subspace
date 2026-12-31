import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { identityQuery } from "@/integrations/identity/queries.ts";
import { liveTestTransport } from "@/test/live-transport.ts";
import { answerCalls, readDecision } from "@/test/reference-cards.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices, signInAs } from "@/test/services.ts";

import { refKeys } from "./keys.ts";
import { useDecisionKeys, useResolvedRef } from "./queries.ts";

const decisionKey = "D-00035-PLAT";

interface TilesProps {
  /** The decision that a tile shows. */
  readonly shown: string;
  /** The ID of a decision that an issue's activity names. */
  readonly logged: string;
}

function Tiles({ shown, logged }: TilesProps) {
  const issue = useResolvedRef({ kind: "issue", key: "PLAT-3" });
  const decision = useResolvedRef({ kind: "decision", key: shown });
  const keys = useDecisionKeys([logged]);

  const title = (ref: typeof issue) =>
    ref && ref.kind !== "pullRequest" ? ref.title : "none";

  return (
    <>
      <p>Issue: {title(issue)}</p>
      <p>Decision: {title(decision)}</p>
      <p>Activity: {keys.get(logged) ?? "none"}</p>
    </>
  );
}

async function renderTiles(shown = decisionKey) {
  const live = liveTestTransport();
  const services = createTestServices({ transport: live.transport });
  const { id } = await readDecision(`/decisions/${decisionKey}`);

  await signInAs(services);
  await services.queryClient.query(identityQuery(services.api));
  services.live.start();
  await waitFor(() => {
    expect(services.live.getStatus()).toBe("live");
  });
  renderWithProviders(<Tiles shown={shown} logged={id} />, services);

  return { live, services, id };
}

const settled = async (
  { queryClient }: Awaited<ReturnType<typeof renderTiles>>["services"],
  calls: { readonly answered: () => number },
  count: number,
) =>
  waitFor(() => {
    expect(calls.answered()).toBe(count);
    expect(queryClient.isFetching()).toBe(0);
  });

describe("reference tiles", () => {
  it("does not bring back a title that was read before access changed", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const reads = answerCalls({ title: "Secret", held }, { title: null });
    // The logged decision has no tile yet: that opens once its key has resolved.
    const { services } = await renderTiles("D-00041-PLAT");

    await waitFor(() => {
      expect(reads.calls).toHaveLength(1);
    });
    act(() => {
      services.accessResets.run();
    });
    await settled(services, reads, 1);
    release();
    await settled(services, reads, 2);
    await act(async () =>
      services.queryClient.refetchQueries({ queryKey: refKeys.all }),
    );

    const cached = services.queryClient
      .getQueryCache()
      .getAll()
      .map(({ state }) => state.data);

    expect(JSON.stringify(cached)).not.toContain("Secret");
    expect(screen.getByText("Activity: none")).toBeVisible();
  });
});
