import { describe, expect, it } from "vitest";

import { exampleFleet, ships } from "@/mocks/fixtures/fleets.ts";
import { requestOf } from "@/test/channels.ts";

import { fleetChannels, requestChannel } from "./channels.ts";

describe("fleetChannels", () => {
  it("names Starbase, command and each ship with its captain", () => {
    const fleet = fleetChannels(exampleFleet);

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
    });
  });

  it("falls back to the installer's names, and to the ship's own without a captain", () => {
    const fleet = fleetChannels({
      ...exampleFleet,
      starbaseChannel: null,
      commandChannel: null,
      ships: [
        { id: ships.harbour, name: "Harbour", channel: null },
        { id: "ship-new", name: "Lantern", channel: null },
      ],
    });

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

describe("requestChannel", () => {
  it("is the asking ship, or Starbase", () => {
    const fleet = fleetChannels(exampleFleet);

    const channelOf = (shipId: string | null) =>
      requestChannel(fleet, requestOf({ shipId })).label;

    expect(channelOf(ships.beacon)).toBe("Beacon");
    expect(channelOf(null)).toBe("starbase");
    expect(channelOf("ship-gone")).toBe("starbase");
  });
});
