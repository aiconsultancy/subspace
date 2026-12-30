import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { problem } from "@/mocks/http.ts";
import {
  channelPath,
  failReads,
  findHeadline,
  main,
  openChannels,
} from "@/test/channels-page.ts";
import { addLocalFleet } from "@/test/local-fleet.ts";
import { server } from "@/test/msw-server.ts";

describe("Channels", () => {
  it("opens the first fleet's Starbase from the bare address", async () => {
    const { router } = await openChannels("/channels");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(channelPath("starbase"));
    });
    await findHeadline("The customer portal comes first until 18 December.");
  });

  it("lists each fleet's channels with what they need from the person", async () => {
    const { container } = await openChannels(channelPath(ships.beacon));
    await findHeadline("Changing plan works, and waits for three answers.");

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

  it("leaves out a fleet that was never set up", async () => {
    await addLocalFleet();
    const { router } = await openChannels("/channels");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(channelPath("starbase"));
    });

    const list = within(screen.getByRole("navigation", { name: "Channels" }));

    expect(
      list
        .getAllByRole("region")
        .map((fleet) => fleet.getAttribute("aria-label")),
    ).toStrictEqual(["Example fleet", "Training fleet"]);
  });

  it.each(["/channels", "/channels/comms"])(
    "says at %s that none of the person's fleets is set up",
    async (address) => {
      await addLocalFleet({ alone: true });
      const { container } = await openChannels(address);

      await main().findByRole("heading", { name: "No channels yet" });
      expect(screen.queryByRole("navigation", { name: "Channels" })).toBeNull();
      await expect(axe(container)).resolves.toHaveNoViolations();
    },
  );

  it("narrows the list and Comms to an initiative's fleets", async () => {
    const user = userEvent.setup();
    await openChannels("/channels/comms");
    await main().findByRole("link", { name: /Rotate agent API tokens/u });

    await user.click(
      await screen.findByRole("button", { name: "Mobile client" }),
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

  it("includes inherited fleets once and never guesses a shared channel’s initiative", async () => {
    const user = userEvent.setup();
    await openChannels(channelPath(ships.beacon));
    await findHeadline("Changing plan works, and waits for three answers.");
    await user.click(await screen.findByRole("button", { name: "Payments" }));
    expect(
      main().getAllByRole("region", { name: "Example fleet" }),
    ).toHaveLength(1);
    expect(main().queryByRole("region", { name: "Training fleet" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Mobile client" }));
    await findHeadline("Changing plan works, and waits for three answers.");
    expect(main().queryByRole("button", { name: /Switch to/u })).toBeNull();
    expect(
      main().getByRole("region", { name: "Training fleet" }),
    ).toBeVisible();
  });

  it("keeps Channels reachable without a fleet for the selected initiative", async () => {
    const user = userEvent.setup();
    await openChannels("/channels/comms");
    await user.click(await screen.findByRole("button", { name: "Research" }));
    await main().findByRole("heading", { name: "No channels yet" });
    expect(screen.getByRole("link", { name: "Channels" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "All initiatives" }));
    await main().findByRole("region", { name: "Training fleet" });
  });

  it("reads every fleet's requests again after they all failed", async () => {
    failReads("channel-statuses");
    const user = userEvent.setup();
    await openChannels("/channels/comms");
    await main().findByRole("heading", {
      name: "This list of requests did not load",
    });

    server.resetHandlers();
    await user.click(main().getByRole("button", { name: "Try again" }));

    await waitFor(() => {
      expect(
        within(main().getByRole("list", { name: "Requests" })).getAllByRole(
          "listitem",
        ),
      ).toHaveLength(7);
    });
    expect(main().queryByRole("alert")).toBeNull();
  });

  it("offers another try when only some of the fleets that failed can be read again", async () => {
    failReads("channel-statuses");
    server.use(
      http.get(`*/api/v1/fleets/${exampleFleet.id}/channel-statuses`, () =>
        problem(404, "Channel unavailable."),
      ),
    );
    const user = userEvent.setup();
    await openChannels("/channels/comms");
    await main().findByRole("heading", {
      name: "This list of requests did not load",
    });

    server.resetHandlers();
    await user.click(main().getByRole("button", { name: "Try again" }));

    await main().findByRole("link", { name: /Rotate agent API tokens/u });
    expect(main().queryByRole("alert")).toBeNull();
  });

  it("offers another try when the fleets did not load", async () => {
    server.use(
      http.get("*/api/v1/me/fleets", () => problem(503, "Try again later.")),
    );
    const user = userEvent.setup();
    await openChannels(channelPath("starbase"));
    await main().findByRole("heading", {
      name: "This channel list did not load",
    });

    server.resetHandlers();
    await user.click(main().getByRole("button", { name: "Try again" }));

    await expect(
      findHeadline("The customer portal comes first until 18 December."),
    ).resolves.toBeVisible();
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
