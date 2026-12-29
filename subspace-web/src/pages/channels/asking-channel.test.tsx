import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf, statusOf } from "@/test/channels.ts";
import { findHeadline, main, openChannels } from "@/test/channels-page.ts";
import { server } from "@/test/msw-server.ts";

const fleet = `/channels/${trainingFleet.id}`;

/** One request on Starbase, optionally also on its ship before its first briefing. */
function askFromShip(onShip: boolean) {
  const actions = [requestOf({ shipId: ships.skiff })];

  server.use(
    http.get(`*/api/v1/fleets/${trainingFleet.id}/channel-statuses`, () =>
      HttpResponse.json({
        items: [
          statusOf({ actions }),
          statusOf({
            shipId: ships.skiff,
            enabled: false,
            current: null,
            freshness: "empty",
            actions: onShip ? actions : [],
          }),
        ],
      }),
    ),
  );
}

describe("the channel that shows a ship's request", () => {
  it.each([
    ["the ship", true, `${fleet}/${ships.skiff}`],
    [
      "Starbase when only Starbase carries the request",
      false,
      `${fleet}/starbase`,
    ],
  ])("is %s in Comms", async (_case, onShip, address) => {
    askFromShip(onShip);
    await openChannels("/channels/comms");

    await expect(
      main().findByRole("link", { name: /Choose a limit/u }),
    ).resolves.toHaveAttribute("href", address);
  });

  it.each([
    ["names the ship", true, 1],
    ["leaves out a ship without the request", false, 0],
  ])("%s at the foot of Starbase", async (_case, onShip, links) => {
    askFromShip(onShip);
    await openChannels(`${fleet}/starbase`);
    await findHeadline("The limit is holding");

    expect(
      main().queryAllByRole("link", { name: "#training-skiff" }),
    ).toHaveLength(links);
  });
});
