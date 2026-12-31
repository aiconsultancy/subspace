import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf } from "@/test/channels.ts";
import {
  asks,
  holdReads,
  settled,
  statusesPath,
} from "@/test/fleet-requests.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const decisionsPath = "*/api/v1/decisions";

interface Decision {
  id: string;
  identifier: string;
}

/** The open decisions of `filter`, of which there are at least two without one. */
async function openDecisions(filter = "") {
  const { body } = await call<{ items: [Decision, Decision] }>(
    `/decisions?status=proposed${filter}`,
  );

  return body.items;
}

/** From now on, these open decisions are assigned to the person. */
function assign(...items: Decision[]) {
  server.use(
    http.get(decisionsPath, () =>
      HttpResponse.json({ items, nextCursor: null }),
    ),
  );
}

describe("decisions fleets ask for in Needs you", { timeout: 30_000 }, () => {
  it("reads the fleets again for an issue change, and not the decisions", async () => {
    const page = await renderLive("/");

    await screen.findAllByRole("link", { name: /^Decision ·/u });
    await settled(page);

    const decisions = countRequests(server.events, "/api/v1/decisions");

    const statuses = countRequests(
      server.events,
      `/api/v1/fleets/${exampleFleet.id}/channel-statuses`,
    );

    act(() => {
      page.live.change("PLAT", "issue-1", "PLAT-1");
    });
    await waitFor(() => {
      expect(statuses()).toBe(1);
      expect(page.services.queryClient.isFetching()).toBe(0);
    });
    expect(decisions()).toBe(0);
  });

  it("shows a decision once when fleets also ask for it", async () => {
    const [{ id, identifier }] = await openDecisions("&assignedToMe=true");

    const assigned = requestOf({
      id,
      kind: "decision",
      reference: identifier,
      urgent: true,
    });

    const other = requestOf({
      id: "decision-other",
      kind: "decision",
      reference: "D-00901-PLAT",
    });

    asks(exampleFleet.id, null, [assigned, other]);
    asks(trainingFleet.id, null, [assigned, other]);
    await renderApp("/");

    await expect(
      screen.findByRole("link", {
        name: new RegExp(`^Decision · Urgent · ${identifier}`, "u"),
      }),
    ).resolves.toBeVisible();
    expect(
      screen
        .getAllByRole("link", { name: /^Fleet request/u })
        .map((row) => row.textContent),
    ).toStrictEqual([expect.stringContaining("Your decision · D-00901-PLAT")]);
  });

  it("does not turn the person's own decision into a request when it goes, until the fleet asks again", async () => {
    const [{ id, identifier: reference }] =
      await openDecisions("&assignedToMe=true");

    const decisionRow = new RegExp(`^Decision · ${reference}`, "u");
    const requestRow = new RegExp(`^Fleet request · .*${reference}`, "u");

    asks(exampleFleet.id, null, [
      requestOf({ id, kind: "decision", reference }),
      requestOf(),
    ]);
    const page = await renderLive("/");

    await screen.findByRole("link", { name: /^Fleet request · .*PLAT-4/u });
    await screen.findByRole("link", { name: decisionRow });

    await settled(page);

    const { release } = holdReads(statusesPath(exampleFleet.id));

    assign();
    act(() => {
      page.live.decisionChanged();
    });
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: decisionRow })).toBeNull();
    });
    expect(screen.queryByRole("link", { name: requestRow })).toBeNull();

    release();
    await expect(
      screen.findByRole("link", { name: requestRow }),
    ).resolves.toBeVisible();
  });

  it("does not turn them into requests when they go one after the other", async () => {
    const [first, second] = await openDecisions();

    assign(first, second);
    asks(
      exampleFleet.id,
      null,
      [first, second].map(({ id, identifier: reference }) =>
        requestOf({ id, kind: "decision", reference, urgent: true }),
      ),
    );
    asks(trainingFleet.id, null, []);
    const page = await renderLive("/");

    // Both are marked urgent once the fleet's status has been read.
    const urgentRows = /^Decision · Urgent ·/u;

    await waitFor(() => {
      expect(screen.getAllByRole("link", { name: urgentRows })).toHaveLength(2);
    });
    await settled(page);
    holdReads(statusesPath(exampleFleet.id));

    assign(second);
    act(() => {
      page.live.decisionChanged();
    });
    await waitFor(() => {
      expect(screen.getAllByRole("link", { name: urgentRows })).toHaveLength(1);
    });

    assign();
    act(() => {
      page.live.decisionChanged();
    });
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: urgentRows })).toBeNull();
    });
    expect(screen.queryByRole("link", { name: /^Fleet request/u })).toBeNull();
  });
});
