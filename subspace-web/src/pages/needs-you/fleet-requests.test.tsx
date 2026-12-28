import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf } from "@/test/channels.ts";
import {
  askToMerge,
  askUrgently,
  asks,
  mergeRow,
  refuse,
  statusesPath,
  urgentRow,
} from "@/test/fleet-requests.ts";
import { renderApp } from "@/test/render.tsx";

function rows() {
  return within(screen.getByRole("list", { name: "Needs you" })).getAllByRole(
    "link",
  );
}

describe("fleet requests in Needs you", () => {
  beforeEach(() => {
    askToMerge();
    askUrgently();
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

  it("keeps one fleet's requests when another's do not load, and tries again", async () => {
    const user = userEvent.setup();

    refuse(statusesPath(trainingFleet.id), 500);
    await renderApp("/");

    await expect(
      screen.findByText("Some fleet requests did not load."),
    ).resolves.toBeVisible();
    expect(screen.getByRole("link", { name: mergeRow })).toBeVisible();

    askUrgently();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("link", { name: urgentRow }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
