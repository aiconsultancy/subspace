import { describe, expect, it } from "vitest";

import { formatAge, formatDate } from "./dates.ts";

/* Vitest runs with TZ=UTC. */
describe("formatDate", () => {
  const value = "2026-12-02T09:14:00Z";

  it.each([
    ["date", "2 Dec 2026"],
    ["datetime", "2 Dec 2026 at 09:14"],
    ["time", "09:14"],
    ["short", "2 Dec"],
  ] as const)("formats the %s style", (style, expected) => {
    expect(formatDate(value, style)).toBe(expected);
  });

  it("keeps calendar dates on their day", () => {
    expect(formatDate("2026-01-31")).toBe("31 Jan 2026");
  });

  it.each([null, undefined, "not a date"])("shows a dash for %s", (input) => {
    expect(formatDate(input)).toBe("—");
  });
});

describe("formatAge", () => {
  const now = new Date("2026-12-04T12:00:00Z");

  it.each([
    ["2026-12-04T11:59:30Z", "just now"],
    ["2026-12-04T11:55:00Z", "5m ago"],
    ["2026-12-04T09:00:00Z", "3h ago"],
    ["2026-12-02T12:00:00Z", "2d ago"],
    ["2026-11-20T12:00:00Z", "20 Nov 2026"],
    ["2026-12-04", "today"],
    ["2026-12-03", "yesterday"],
    ["2026-12-01", "3d ago"],
  ])("ages %s as %s", (value, expected) => {
    expect(formatAge(value, now)).toBe(expected);
  });
});
