import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf } from "@/test/channels.ts";
import { asks, holdReads, statusesPath } from "@/test/fleet-requests.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const decisionsPath = "*/api/v1/decisions";

/** An open decision assigned to the person. */
async function ownDecision() {
  const { body } = await call<{
    items: [{ id: string; identifier: string }];
  }>("/decisions?assignedToMe=true&status=proposed");

  return body.items[0];
}

describe("decisions fleets ask for in Needs you", { timeout: 30_000 }, () => {
  it("shows a decision once when fleets also ask for it", async () => {
    const { id, identifier } = await ownDecision();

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
    const { id, identifier: reference } = await ownDecision();
    const decisionRow = new RegExp(`^Decision · ${reference}`, "u");
    const requestRow = new RegExp(`^Fleet request · .*${reference}`, "u");

    asks(exampleFleet.id, null, [
      requestOf({ id, kind: "decision", reference }),
      requestOf(),
    ]);
    const { live } = await renderLive("/");

    await screen.findByRole("link", { name: /^Fleet request · .*PLAT-4/u });
    await screen.findByRole("link", { name: decisionRow });

    const { release } = holdReads(statusesPath(exampleFleet.id));

    server.use(
      http.get(decisionsPath, () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    act(() => {
      live.decisionChanged();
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
});
