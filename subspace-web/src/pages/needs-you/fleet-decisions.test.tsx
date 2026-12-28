import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf } from "@/test/channels.ts";
import { asks } from "@/test/fleet-requests.ts";
import { call } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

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
});
