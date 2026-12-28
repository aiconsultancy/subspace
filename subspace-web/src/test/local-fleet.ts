/** The fleet that the first development sign-in makes, which nobody sets up. */
import { HttpResponse, http } from "msw";

import {
  exampleFleet,
  listedFleets,
  trainingFleet,
} from "@/mocks/fixtures/fleets.ts";

import { get, json } from "./mock-requests.ts";
import { server } from "./msw-server.ts";

import type { Fleet, FleetAccess } from "@/integrations/fleets/types.ts";

export const localFleet: Fleet = {
  ...exampleFleet,
  id: "00000000-0000-4000-8000-000000000049",
  slug: "local",
  name: "Local fleet",
  ircWebsocketUrl: null,
  irc: { ...exampleFleet.irc, websocketUrl: null },
  starbaseChannel: null,
  commandChannel: null,
  rearAdmiralName: null,
  captainNames: [],
  agents: [],
  ships: [],
};

/** Lists it before the sample fleets, or alone, for a person who administers every fleet. */
export async function addLocalFleet({ alone = false } = {}) {
  const items = [localFleet, ...(alone ? [] : listedFleets())];

  const access = await json<FleetAccess>(
    await get(`/fleets/${trainingFleet.id}/access`),
  );

  server.use(
    http.get("*/api/v1/fleets", () =>
      HttpResponse.json({ items, nextCursor: null }),
    ),
    http.get("*/api/v1/me/fleets", () =>
      HttpResponse.json({
        items: items.map(({ id, name }) => ({
          id,
          name,
          role: "fleetAdmin",
          canMessage: true,
        })),
      }),
    ),
    http.get(`*/api/v1/fleets/${localFleet.id}/access`, () =>
      HttpResponse.json(access),
    ),
    http.get(`*/api/v1/fleets/${localFleet.id}/channel-statuses`, () =>
      HttpResponse.json({ items: [] }),
    ),
  );
}
