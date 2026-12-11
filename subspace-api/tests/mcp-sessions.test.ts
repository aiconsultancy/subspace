import { expect, test } from "bun:test";
import { isSession, newSession } from "../src/mcp-sessions";

test("a session ID is visible ASCII and unique, and shaped as this server makes them", () => {
  const session = newSession();
  expect(session).toMatch(/^[\x21-\x7e]+$/u);
  expect(newSession()).not.toBe(session);
  expect(isSession(session)).toBe(true);
});

test("an ID of any other shape is not a session this server makes", () => {
  const session = newSession();
  for (const other of [
    session.slice(0, -1),
    `${session}A`,
    `${session}.`,
    ` ${session}`,
    session.replace("ui.", "UI."),
    `ui.${"!".repeat(22)}`,
    `${"A".repeat(22)}.1796950000.${"B".repeat(43)}`,
    "",
  ]) {
    expect([other, isSession(other)]).toEqual([other, false]);
  }
});
