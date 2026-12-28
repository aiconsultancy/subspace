import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import {
  channelPath,
  findHeadline,
  main,
  openChannels,
} from "@/test/channels-page.ts";
import { server } from "@/test/msw-server.ts";

describe("Channels", () => {
  it("opens the first fleet's Starbase from the bare address", async () => {
    const { router } = await openChannels("/channels");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(channelPath("starbase"));
    });
    await findHeadline("Back off before reconnecting the update stream");
  });

  it("lists each fleet's channels with what they need from the person", async () => {
    const { container } = await openChannels(channelPath(ships.beacon));
    await findHeadline("Rotate agent API tokens every 30 days");

    const list = within(screen.getByRole("navigation", { name: "Channels" }));
    expect(list.getByRole("link", { name: /^Comms/u })).toHaveAccessibleName(
      "Comms, 7 requests",
    );

    const fleet = within(list.getByRole("region", { name: "Example fleet" }));

    expect(
      fleet
        .getAllByRole("link")
        .map((link) => link.textContent.replace(/^#/u, "")),
    ).toStrictEqual([
      "starbase3, 3 requests",
      "command",
      "Anvil",
      "Beacon2, 2 requests",
      "Compass",
      "Harbour",
    ]);
    expect(
      fleet.getByRole("link", { name: "Beacon, 2 requests" }),
    ).toHaveAttribute("aria-current", "page");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("narrows the list and Comms to an initiative's fleets", async () => {
    const user = userEvent.setup();
    await openChannels("/channels/comms");
    await main().findByRole("link", { name: /Rotate agent API tokens/u });

    await user.selectOptions(
      main().getByRole("combobox", { name: "Initiative" }),
      "Mobile client",
    );

    await waitFor(() => {
      expect(
        main().queryByRole("region", { name: "Example fleet" }),
      ).toBeNull();
    });
    expect(
      main().getByRole("region", { name: "Training fleet" }),
    ).toBeVisible();
    expect(
      main().queryByRole("link", { name: /Rotate agent API tokens/u }),
    ).toBeNull();
  });

  it("lists requests urgent first in Comms and opens the channel that asks", async () => {
    const user = userEvent.setup();
    const { router, container } = await openChannels("/channels/comms");
    const requests = await main().findByRole("list", { name: "Requests" });

    await waitFor(() => {
      expect(within(requests).getAllByRole("listitem")).toHaveLength(7);
    });
    expect(within(requests).getAllByRole("listitem")[0]).toHaveTextContent(
      "Urgent · MOB-3",
    );
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(
      within(requests).getByRole("link", { name: /Approve a larger/u }),
    );
    expect(router.state.location.pathname).toBe(
      `/channels/${trainingFleet.id}/${ships.skiff}`,
    );
  });

  it("says that a ship has no channel yet, and does not wait for its messages", async () => {
    const { ships: all, agents } = exampleFleet;

    server.use(
      http.get("*/api/v1/fleets", () =>
        HttpResponse.json({
          items: [
            {
              ...exampleFleet,
              ships: all.map((ship) => ({ ...ship, channel: null })),
              agents: agents.map((agent) => ({ ...agent, ircNick: null })),
            },
          ],
          nextCursor: null,
        }),
      ),
    );

    await openChannels(`${channelPath(ships.beacon)}?tab=messages`);

    await main().findByRole("heading", {
      name: "This ship has no channel yet",
    });
    expect(main().queryByText("Loading messages…")).toBeNull();
  });

  it("offers a way back from an unknown channel", async () => {
    await openChannels(channelPath("no-such-ship"));

    await main().findByRole("heading", { name: "Channel unavailable" });
    expect(
      main().getAllByRole("link", { name: "Back to channels" }).at(-1),
    ).toHaveAttribute("href", "/channels");
  });
});
