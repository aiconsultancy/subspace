import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { decisionId } from "@/mocks/fixtures/decision-seeds.ts";
import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { liveTestTransport } from "@/test/live-transport.ts";
import {
  answerCalls,
  answerDetails,
  withoutReferenceCards,
} from "@/test/reference-cards.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createPageServices } from "@/test/services.ts";

import { refKeys } from "./keys.ts";
import { useResolvedRef } from "./queries.ts";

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
  const activity = useResolvedRef({ kind: "decision", key: logged });

  const title = (ref: typeof issue) =>
    ref && ref.kind !== "pullRequest" ? ref.title : "none";

  return (
    <>
      <p>Issue: {title(issue)}</p>
      <p>Decision: {title(decision)}</p>
      <p>Activity: {activity?.key ?? "none"}</p>
    </>
  );
}

async function renderTiles(shown = decisionKey) {
  const live = liveTestTransport();
  const services = await createPageServices({ transport: live.transport });
  const id = decisionId(35);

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

  it.each([
    { from: "its card", answer: answerCalls },
    { from: "an older replica's detail", answer: answerDetails },
  ])(
    "shows a change that arrives during a tile's first read of $from",
    async ({ answer }) => {
      const { promise: held, resolve: release } = Promise.withResolvers<void>();
      const reads = answer({ title: "Before", held }, { title: "After" });
      const { live, services, id } = await renderTiles();
      const once = ["PLAT-3", decisionKey, id].toSorted();

      await waitFor(() => {
        expect(reads.calls.flat().toSorted()).toStrictEqual(once);
      });
      act(() => {
        live.change("PLAT", issueIdOf("PLAT-3"), "PLAT-3");
        live.decisionChanged(id, decisionKey);
      });
      release();
      await waitFor(() => {
        expect(reads.calls.flat().toSorted()).toStrictEqual(
          [...once, ...once].toSorted(),
        );
      });
      await settled(services, reads, reads.calls.length);

      expect(screen.getByText("Issue: After")).toBeVisible();
      expect(screen.getByText("Decision: After")).toBeVisible();
    },
  );

  it("reads a changed decision's tiles again in one call, and no other tile", async () => {
    const reads = answerCalls({ title: "Before" }, { title: "After" });
    const { live, services, id } = await renderTiles();

    await screen.findByText("Decision: Before");
    act(() => {
      live.decisionChanged(decisionId(41), "D-00041-PLAT");
    });
    expect(services.queryClient.isFetching()).toBe(0);
    act(() => {
      live.decisionChanged(id, decisionKey);
    });

    await screen.findByText("Decision: After");
    expect(reads.calls).toHaveLength(2);
    expect(reads.calls[1]?.toSorted()).toStrictEqual(
      [id, decisionKey].toSorted(),
    );
    expect(screen.getByText("Issue: Before")).toBeVisible();
  });

  it("leaves decisions alone where each would be a request of its own", async () => {
    await withoutReferenceCards();
    const { live, services, id } = await renderTiles();

    await screen.findByText(`Activity: ${decisionKey}`);

    act(() => {
      live.decisionChanged(id, decisionKey);
    });

    expect(services.queryClient.isFetching()).toBe(0);
  });

  it("tries a failed first call again, and keeps the tiles when a later one fails", async () => {
    const reads = answerCalls(
      { title: null, status: 503 },
      { title: "Shown" },
      { title: null, status: 403 },
    );

    const { live, services } = await renderTiles();

    await screen.findByText("Decision: Shown");
    expect(screen.getByText(`Activity: ${decisionKey}`)).toBeVisible();
    act(() => {
      live.reconnect();
    });
    await waitFor(() => {
      expect(reads.calls).toHaveLength(3);
    });
    await settled(services, reads, 3);

    expect(screen.getByText("Issue: Shown")).toBeVisible();
    expect(screen.getByText("Decision: Shown")).toBeVisible();
    expect(screen.getByText(`Activity: ${decisionKey}`)).toBeVisible();
  });
});
