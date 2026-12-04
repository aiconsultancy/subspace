import { describe, expect, it } from "vitest";

import { milestonesByProject } from "@/mocks/fixtures/milestones.ts";

import { layoutTimeline, localToday, splitCode } from "./timeline.ts";

const milestones = milestonesByProject["PLAT"] ?? [];

function layout(today: string) {
  return layoutTimeline({
    start: "2026-10-01",
    target: "2027-01-29",
    today,
    milestones,
  });
}

describe("the project timeline", () => {
  it("runs from the start date to the target", () => {
    const result = layout("2026-12-04");

    expect(result?.from).toBe("2026-10-01");
    expect(result?.to).toBe("2027-01-29");
    expect(result?.ticks.map((tick) => tick.label)).toStrictEqual([
      "Nov",
      "Dec",
      "Jan",
    ]);
  });

  it("marks today and how much of the span has passed", () => {
    const result = layout("2026-12-04");

    expect(result?.today).toBe(53.33);
    expect(result?.elapsed).toBe(result?.today);
  });

  it("leaves today off the line outside the span", () => {
    expect(layout("2027-03-01")?.today).toBeNull();
    expect(layout("2027-03-01")?.elapsed).toBe(100);
    expect(layout("2026-09-01")?.elapsed).toBe(0);
  });

  it("places dated milestones in order and lists undated ones apart", () => {
    const result = layout("2026-12-04");

    expect(result?.marks.map((mark) => mark.code)).toStrictEqual([
      "M0",
      "M1",
      "M2",
      "M3",
      "M4",
    ]);
    expect(result?.marks.find((mark) => mark.next)?.code).toBe("M2");
    expect(result?.marks.at(-1)?.last).toBe(true);
    expect(result?.undated.map((item) => item.name)).toStrictEqual([
      "Hardening",
    ]);
  });

  it("has nothing to draw without a dated milestone", () => {
    expect(
      layoutTimeline({
        start: null,
        target: null,
        today: "2026-12-04",
        milestones: [],
      }),
    ).toBeNull();
  });

  it("starts at the earliest date when the project has no start", () => {
    const result = layoutTimeline({
      start: null,
      target: null,
      today: "2026-12-04",
      milestones,
    });

    expect(result?.from).toBe("2026-10-20");
    expect(result?.to).toBe("2027-01-29");
  });
});

describe("milestone codes and today", () => {
  it.each([
    [
      "M0 Decisions and access",
      0,
      { code: "M0", name: "Decisions and access" },
    ],
    ["M12: Go-live", 3, { code: "M12", name: "Go-live" }],
    ["Hardening", 5, { code: "6", name: "Hardening" }],
    ["M3", 2, { code: "3", name: "M3" }],
  ])("splits %s", (name, index, expected) => {
    expect(splitCode(name, index)).toStrictEqual(expected);
  });

  it("reads today in the browser's time zone", () => {
    expect(localToday(new Date(2026, 11, 4, 23, 30))).toBe("2026-12-04");
  });
});
