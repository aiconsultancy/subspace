import { describe, expect, it } from "vitest";

import { cutRun, nextThread } from "./thread-marks.ts";

const mark = (id: string, start: number, end: number) => ({
  id,
  start,
  end,
  label: id,
});

/** The parts of a run from 10 to 20, each with the marks over it. */
function parts(...marks: readonly ReturnType<typeof mark>[]) {
  return cutRun({ start: 10, end: 20 }, marks).map(
    ({ start, end, marks: over }) =>
      `${String(start)}-${String(end)} ${over.map(({ id }) => id).join("")}`,
  );
}

describe("cutRun", () => {
  it.each([
    ["no mark", [], ["10-20 "]],
    ["marks beside it", [mark("a", 0, 10), mark("b", 20, 30)], ["10-20 "]],
    ["a mark over all of it", [mark("a", 0, 30)], ["10-20 a"]],
    ["a mark inside it", [mark("a", 12, 15)], ["10-12 ", "12-15 a", "15-20 "]],
    [
      "marks that overlap",
      [mark("a", 5, 14), mark("b", 12, 18)],
      ["10-12 a", "12-14 ab", "14-18 b", "18-20 "],
    ],
    [
      "one mark in another, and one like it",
      [mark("a", 10, 20), mark("b", 12, 14), mark("c", 12, 14)],
      ["10-12 a", "12-14 abc", "14-20 a"],
    ],
  ])("cuts a run by %s", (_, marks, expected) => {
    expect(parts(...marks)).toStrictEqual(expected);
  });
});

describe("nextThread", () => {
  it("goes through the threads of one place in turn", () => {
    expect(nextThread(["a", "b"], null)).toBe("a");
    expect(nextThread(["a", "b"], "a")).toBe("b");
    expect(nextThread(["a", "b"], "b")).toBe("a");
    expect(nextThread(["a", "b"], "elsewhere")).toBe("a");
  });
});
