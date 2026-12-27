import { describe, expect, it } from "vitest";

import { exampleFleet, ships } from "@/mocks/fixtures/fleets.ts";
import { readStatuses, requestOf, statusOf } from "@/test/channels.ts";

import { fleetChannels, requestChannel } from "./channels.ts";

/** Rowan has left, and Moss serves as crew. */
const changedAgents = exampleFleet.agents.map((agent) => ({
  ...agent,
  available: agent.name !== "Rowan",
  rank: agent.name === "Moss" ? ("crew" as const) : agent.rank,
}));

describe("fleetChannels", () => {
  it("names Starbase, command and each ship with its captain", () => {
    const fleet = fleetChannels(exampleFleet, true);

    expect(fleet.starbase).toMatchObject({
      name: "#example-starbase",
      officer: "Rowan",
    });
    expect(fleet.command.name).toBe("#example-command");
    expect(fleet.ships).toContainEqual({
      id: ships.harbour,
      kind: "ship",
      shipId: ships.harbour,
      name: "#example-harbour",
      label: "Harbour",
      officer: "Sable",
      officerNick: "example-sable",
    });
  });

  it("keeps who left for the names in old messages, and addresses only who is there", () => {
    const fleet = fleetChannels(
      { ...exampleFleet, agents: changedAgents },
      true,
    );

    expect(fleet.officers[0]).toMatchObject({
      name: "Rowan",
      rank: "Rear admiral",
      available: false,
    });
    expect(fleet.officers.at(-1)).toMatchObject({ name: "Moss", rank: "Crew" });
    expect(fleet.starbase.officerNick).toBeNull();
  });

  it("falls back to the installer's names, and to the ship's own without a captain", () => {
    const fleet = fleetChannels(
      {
        ...exampleFleet,
        starbaseChannel: null,
        commandChannel: null,
        ships: [
          { id: ships.harbour, name: "Harbour", channel: null },
          { id: "ship-new", name: "Lantern", channel: null },
        ],
      },
      true,
    );

    expect(
      [fleet.starbase, fleet.command, ...fleet.ships].map(({ name }) => name),
    ).toStrictEqual([
      "#example-starbase",
      "#example-command",
      "#example-sable",
      "Lantern",
    ]);
    expect(fleet.ships[1]?.officer).toBeNull();
  });
});

describe("the officer of Starbase and command", () => {
  const rowan = exampleFleet.agents.filter(({ name }) => name === "Rowan");

  const retired = rowan.map((agent) => ({
    ...agent,
    userId: "00000000-0000-4000-8000-000000071099",
    name: "Alder",
    ircNick: "example-alder",
    available: false,
  }));

  it.each([
    [
      "the one who succeeded another",
      [...retired, ...rowan],
      "Rowan",
      "example-rowan",
    ],
    ["nobody, while there is no successor", retired, null, null],
  ])("is %s", (_case, agents, officer, officerNick) => {
    const fleet = fleetChannels(
      { ...exampleFleet, rearAdmiralName: "Alder", agents },
      true,
    );

    expect(fleet.starbase).toMatchObject({ officer, officerNick });
    expect(fleet.command).toMatchObject({ officer, officerNick });
  });
});

describe("requestChannel", () => {
  const request = requestOf({ shipId: ships.beacon });
  const starbase = statusOf({ actions: [request] });
  const ship = { shipId: ships.beacon, actions: [request] };

  it.each([
    ["the asking ship", ship, "Beacon"],
    [
      "Starbase while the ship's status is off",
      { ...ship, enabled: false },
      "starbase",
    ],
    [
      "Starbase when the ship's status leaves it out",
      { ...ship, actions: [] },
      "starbase",
    ],
  ])("is %s", (_case, fields, label) => {
    expect(
      requestChannel(
        fleetChannels(
          exampleFleet,
          true,
          readStatuses(starbase, statusOf(fields)),
        ),
        request,
      ).label,
    ).toBe(label);
  });

  it("is Starbase for a request of its own, or of a ship that is gone", () => {
    const requests = [requestOf(), requestOf({ shipId: "ship-gone" })];

    const fleet = fleetChannels(
      exampleFleet,
      true,
      readStatuses(statusOf({ actions: requests })),
    );

    expect(
      requests.map((own) => requestChannel(fleet, own).label),
    ).toStrictEqual(["starbase", "starbase"]);
  });
});
