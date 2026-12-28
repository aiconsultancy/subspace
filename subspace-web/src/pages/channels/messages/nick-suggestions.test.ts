import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { fleetChannels } from "@/pages/channels/channels.ts";

import {
  addressTo,
  chosenNick,
  readNickQuery,
  suggestOfficers,
} from "./nick-suggestions.ts";

const { officers } = fleetChannels(exampleFleet, true);

/** The names suggested with the caret at the end of `text`. */
function suggested(text: string) {
  const query = readNickQuery(text, text.length);

  return query === null
    ? null
    : suggestOfficers(officers, query).map(({ displayName }) => displayName);
}

describe("nick suggestions", () => {
  it.each([
    ["@", ["Rowan", "Moss", "Perseus", "Juno", "Sable"]],
    ["Hello @per", ["Perseus"]],
    ["Hello @example-ju", ["Juno"]],
    ["ros", []],
    ["mos", ["Moss"]],
    ["", null],
    ["Hello mos", null],
    ["ada@example", null],
    ["@Moss ", null],
  ])("reads %j", (text, names) => {
    expect(suggested(text)).toStrictEqual(names);
  });

  it("leaves out an officer who left the fleet", () => {
    const query = { from: 0, text: "", mention: true };

    const former = officers.map((officer) => ({
      ...officer,
      available: false,
    }));

    expect(suggestOfficers(former, query)).toStrictEqual([]);
  });

  it("addresses at the start, and mentions elsewhere", () => {
    const start = { from: 0, text: "mos", mention: false };

    expect(chosenNick(start, "example-moss")).toBe("example-moss, ");
    expect(chosenNick({ ...start, mention: true }, "example-moss")).toBe(
      "@example-moss ",
    );
  });

  it.each([
    ["", "example-rowan, "],
    ["Any news?", "example-rowan, Any news?"],
    ["@example-moss Any news?", "@example-rowan @example-moss Any news?"],
    ["example-rowan, Any news?", "example-rowan, Any news?"],
    ["Any news, @example-rowan?", "Any news, @example-rowan?"],
  ])("addresses %j once", (text, expected) => {
    expect(addressTo("example-rowan", text)).toBe(expected);
  });
});
