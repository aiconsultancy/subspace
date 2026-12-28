import { describe, expect, it } from "vitest";

import {
  byUrgency,
  formatClock,
  formatDuration,
  isStale,
  progressLabel,
  replyCount,
  requestState,
} from "./request-label.ts";

import type { OfficerProgress } from "@/lib/irc/requests.ts";

const asked = Date.UTC(2026, 11, 3, 9);

const officer = (progress: Partial<OfficerProgress> = {}): OfficerProgress => ({
  officer: "example-perseus",
  label: "Using a tool",
  stage: "working",
  active: true,
  reported: asked + 60_000,
  stale: false,
  staleFrom: null,
  outcome: null,
  took: null,
  ...progress,
});

const ended = (outcome: OfficerProgress["outcome"], took: number | null) =>
  officer({ label: "Ended", active: false, stage: "done", outcome, took });

describe("formatDuration", () => {
  it.each([
    [0, "1 s"],
    [59_999, "59 s"],
    [60_000, "1 min"],
    [242_000, "4 min 2 s"],
    [3_605_000, "1 h"],
    [5_430_000, "1 h 30 min"],
  ])("writes %i ms as %s", (milliseconds, text) => {
    expect(formatDuration(milliseconds)).toBe(text);
  });
});

describe("formatClock", () => {
  it.each([
    [-5, "0:00"],
    [35_900, "0:35"],
    [211_000, "3:31"],
    [3_723_000, "1:02:03"],
  ])("shows %i ms as %s", (milliseconds, text) => {
    expect(formatClock(milliseconds)).toBe(text);
  });
});

describe("progressLabel", () => {
  it.each([
    ["completed", "Done in 4 min 2 s"],
    ["failed", "Failed after 4 min 2 s"],
    ["noOutput", "No output after 4 min 2 s"],
  ] as const)("says how long it took when it %s", (outcome, label) => {
    expect(progressLabel(ended(outcome, 242_000), asked, asked)).toBe(label);
  });

  it("says no time when it is not known", () => {
    expect(progressLabel(ended("failed", null), asked, asked)).toBe("Ended");
  });

  it("runs a clock only while the officer is at work", () => {
    const now = asked + 211_000;

    expect(progressLabel(officer(), asked, now)).toBe("Using a tool 3:31");
    expect(
      progressLabel(officer({ label: "Queued", active: false }), asked, now),
    ).toBe("Queued");
  });

  it("says when a report that is out of date came", () => {
    const late = officer({ staleFrom: asked + 300_000 });

    expect(isStale(late, asked + 299_999)).toBe(false);
    expect(progressLabel(late, asked, asked + 300_000)).toBe(
      "Using a tool, last update 09:01",
    );
  });
});

describe("byUrgency", () => {
  it("puts the worst ending first, then the longest time", () => {
    const officers = [
      ended("completed", 1000),
      ended("completed", 2000),
      officer(),
      ended("noOutput", 1000),
      ended("failed", 1000),
    ];

    expect(
      officers.toSorted(byUrgency).map(({ outcome, took }) => [outcome, took]),
    ).toStrictEqual([
      ["failed", 1000],
      [null, null],
      ["noOutput", 1000],
      ["completed", 2000],
      ["completed", 1000],
    ]);
  });
});

describe("requestState", () => {
  it.each([
    ["running", [officer(), ended("failed", 1)]],
    ["failed", [ended("completed", 1), ended("failed", 1)]],
    ["done", [ended("completed", 1), ended("completed", 2)]],
    ["quiet", [ended("completed", 1), ended("noOutput", 1)]],
    ["quiet", [officer({ stale: true })]],
  ] as const)("is %s", (state, officers) => {
    expect(requestState(officers, asked)).toBe(state);
  });
});

describe("replyCount", () => {
  it("counts one reply and several", () => {
    expect([1, 2].map(replyCount)).toStrictEqual(["1 reply", "2 replies"]);
  });
});
