import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf, statusOf } from "@/test/channels.ts";
import { findHeadline, main, openChannels } from "@/test/channels-page.ts";
import { server } from "@/test/msw-server.ts";

const fleet = `/channels/${trainingFleet.id}`;

/** One request on Starbase and on its ship, whose own status is on or off. */
function askFromShip(enabled: boolean) {
  const actions = [requestOf({ shipId: ships.skiff })];

  server.use(
    http.get(`*/api/v1/fleets/${trainingFleet.id}/channel-statuses`, () =>
      HttpResponse.json({
        items: [
          statusOf({ actions }),
          statusOf({ shipId: ships.skiff, enabled, actions }),
        ],
      }),
    ),
  );
}

describe("the channel that shows a ship's request", () => {
  it.each([
    ["the ship", true, `${fleet}/${ships.skiff}`],
    ["Starbase while the ship's status is off", false, `${fleet}/starbase`],
  ])("is %s in Comms", async (_case, enabled, address) => {
    askFromShip(enabled);
    await openChannels("/channels/comms");

    await expect(
      main().findByRole("link", { name: /Choose a limit/u }),
    ).resolves.toHaveAttribute("href", address);
  });

  it.each([
    ["names the ship", true, 1],
    ["leaves out a ship whose status is off", false, 0],
  ])("%s at the foot of Starbase", async (_case, enabled, links) => {
    askFromShip(enabled);
    await openChannels(`${fleet}/starbase`);
    await findHeadline("The limit is holding");

    expect(
      main().queryAllByRole("link", { name: "#training-skiff" }),
    ).toHaveLength(links);
  });
});
