import { describe, expect, it } from "vitest";

import { fleetComms } from "./fleet-comms.ts";

const connected = { state: "connected" } as const;
const read = { lines: [], older: "none", refusal: null } as const;

describe("what Comms knows of a fleet's messages", () => {
  it.each([
    ["ready", "every channel was read", connected, [read, read]],
    ["loading", "the chat is not open yet", null, []],
    [
      "loading",
      "a channel's first messages are on their way",
      connected,
      [read, { ...read, older: "loading" }],
    ],
    [
      "missing",
      "a channel's messages did not load",
      connected,
      [read, { ...read, older: "failed" }],
    ],
    [
      "missing",
      "the server keeps the person out of a channel",
      connected,
      [read, { ...read, older: "loading", refusal: "Not allowed" }],
    ],
    [
      "offline",
      "the connection is lost",
      { state: "offline", reason: "The chat server cannot be reached." },
      [read],
    ],
  ] as const)("is %s when %s", (expected, _case, status, views) => {
    expect(fleetComms(status, views)).toBe(expected);
  });
});
