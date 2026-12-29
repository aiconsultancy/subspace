import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { localFleet } from "@/test/local-fleet.ts";

import { shownFleets } from "./shown-fleets.ts";

describe("shownFleets", () => {
  it("leaves out a fleet that nobody has set up", () => {
    expect(shownFleets([localFleet, exampleFleet])).toStrictEqual([
      exampleFleet,
    ]);
  });

  it("keeps one that is in use", () => {
    expect(shownFleets([localFleet], [localFleet.id])).toStrictEqual([
      localFleet,
    ]);
  });

  it.each([
    ["officers", { agents: exampleFleet.agents }],
    ["ships", { ships: exampleFleet.ships }],
    ["a Starbase channel", { starbaseChannel: "#new-starbase" }],
    ["a command channel", { commandChannel: "#new-command" }],
    ["a web chat address", { ircWebsocketUrl: "wss://chat.example.test/irc" }],
    ["a Fleet API", { fleetApiUrl: "https://fleet.example.test" }],
    ["AgentsView", { agentsViewUrl: "https://agents.example.test" }],
    ["a machine", { vmHost: "fleet.example.test" }],
  ])("keeps one that has only %s", (_what, part) => {
    const fleet = { ...localFleet, ...part };

    expect(shownFleets([fleet])).toStrictEqual([fleet]);
  });
});
