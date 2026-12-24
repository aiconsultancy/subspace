import { expect, test } from "bun:test";
import { starbaseRollup } from "../src/stores/starbase-rollup";

const tracker = {
  phase: "started",
  headline: "WEB-1 is in progress.",
  body: "",
  nextStep: "",
  trackerDependencies: ["issue"],
};
const ship = {
  key: "lead",
  headline: "Preparing release.",
  body: "",
  nextStep: "Check the build.",
  revision: 1,
  dependencies: ["assignment"],
};
const omitted = {
  ...ship,
  key: "other",
  headline: "Second ".repeat(60).trim(),
  dependencies: ["other"],
  citations: [["review", "old"]] as [string, string][],
};

test("a condensed batch keeps whole entries and binds only the quoted sources", () => {
  expect(starbaseRollup(tracker, [ship, omitted])).toMatchObject({
    phase: "condensed",
    headline: ship.headline,
    nextStep: ship.nextStep,
    body: "More updates in ship channels.",
    bindings: { dependencies: ship.dependencies, citations: [] },
  });
});

test("source overflow uses checked tracker facts, then a neutral notice, preserving outages", () => {
  const sources = Array.from({ length: 129 }, (_, index) => String(index));
  const ships = [{ ...ship, dependencies: sources }];
  expect(starbaseRollup(tracker, ships)).toMatchObject({
    phase: "condensed",
    headline: tracker.headline,
    bindings: { dependencies: ["issue"] },
  });
  for (const facts of [
    { ...tracker, trackerDependencies: sources },
    { ...tracker, headline: "🛰".repeat(481) },
  ]) {
    expect(starbaseRollup(facts, ships)).toMatchObject({
      phase: "condensed",
      headline: "Updates available.",
      bindings: { dependencies: [] },
      tracker: false,
    });
  }
  expect(starbaseRollup({ ...tracker, phase: "unavailable" }, ships).phase).toBe("unavailable");
});
