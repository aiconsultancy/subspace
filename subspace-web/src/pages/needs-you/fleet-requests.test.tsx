import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf, statusOf } from "@/test/channels.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

const mergeRow = /^Fleet request · Merge requested · marsh\/tracker#7 Ship/u;
const urgentRow = /^Fleet request · Urgent · MOB-13 Approve/u;

const merge = requestOf({
  id: "merge",
  kind: "merge",
  reference: "marsh/tracker#7",
  title: "Ship the retry limits",
  createdAt: "2026-12-02T09:00:00Z",
});

const urgent = requestOf({
  id: "urgent",
  shipId: ships.skiff,
  kind: "approval",
  reference: "MOB-13",
  title: "Approve a larger store",
  urgent: true,
  createdAt: "2026-11-01T09:00:00Z",
});

function statusesPath(fleetId: string) {
  return `*/api/v1/fleets/${fleetId}/channel-statuses`;
}

/** The fleet's one channel, a ship or Starbase, asks these. */
function asks(
  fleetId: string,
  shipId: string | null,
  actions: ChannelRequest[],
) {
  server.use(
    http.get(statusesPath(fleetId), () =>
      HttpResponse.json({ items: [statusOf({ shipId, actions })] }),
    ),
  );
}

function rows() {
  return within(screen.getByRole("list", { name: "Needs you" })).getAllByRole(
    "link",
  );
}

describe("fleet requests in Needs you", () => {
  beforeEach(() => {
    asks(exampleFleet.id, null, [merge]);
    asks(trainingFleet.id, ships.skiff, [urgent]);
  });

  it("puts what is urgent first and opens the channel that asks", async () => {
    await renderApp("/");

    const first = await screen.findByRole("link", { name: urgentRow });

    expect(rows()[0]).toBe(first);
    expect(first).toHaveAttribute(
      "href",
      `/channels/${trainingFleet.id}/${ships.skiff}`,
    );
    expect(screen.getByRole("link", { name: mergeRow })).toHaveAttribute(
      "href",
      `/channels/${exampleFleet.id}/starbase`,
    );
  });

  it("shows five and links to the rest in Comms", async () => {
    asks(
      exampleFleet.id,
      null,
      Array.from({ length: 6 }, (_, index) =>
        requestOf({ id: `request-${index}` }),
      ),
    );
    asks(trainingFleet.id, ships.skiff, []);
    await renderApp("/");

    await expect(
      screen.findByRole("link", { name: "More fleet requests" }),
    ).resolves.toHaveAttribute("href", "/channels/comms");
    expect(
      screen.getAllByRole("link", { name: /^Fleet request/u }),
    ).toHaveLength(5);
  });

  it("shows a decision once when fleets also ask for it", async () => {
    const { body } = await call<{
      items: [{ id: string; identifier: string }];
    }>("/decisions?assignedToMe=true&status=proposed");

    const [{ id, identifier }] = body.items;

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

  it("keeps one fleet's requests when another's do not load, and tries again", async () => {
    const user = userEvent.setup();

    server.use(
      http.get(
        statusesPath(trainingFleet.id),
        () => new HttpResponse(null, { status: 500 }),
      ),
    );
    await renderApp("/");

    await expect(
      screen.findByText("Some fleet requests did not load."),
    ).resolves.toBeVisible();
    expect(screen.getByRole("link", { name: mergeRow })).toBeVisible();

    asks(trainingFleet.id, ships.skiff, [urgent]);
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("link", { name: urgentRow }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("leaves them out where the API has no fleet roles", async () => {
    server.use(
      http.get(
        "*/api/v1/me/fleets",
        () => new HttpResponse(null, { status: 404 }),
      ),
    );
    await renderApp("/");

    await screen.findByRole("link", { name: /^Decision/u });
    await screen.findAllByRole("link", { name: /^Awaiting access/u });
    expect(screen.queryByRole("link", { name: /^Fleet request/u })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
