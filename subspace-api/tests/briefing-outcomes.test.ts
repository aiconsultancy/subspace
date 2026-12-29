import { expect, test } from "bun:test";
import { starbaseRollup } from "../src/stores/starbase-rollup";

const ship = {
  key: "ship",
  revision: 1,
  headline: "Keep working.",
  nextStep: "",
  body: "",
  dependencies: ["ship"],
};
const tracker = {
  headline: "WEB-1 is in progress.",
  body: "1 in progress",
  nextStep: "",
  phase: "started",
  trackerDependencies: ["one", "two"],
};
function publish(
  phase: string,
  previousOutcomes?: ReturnType<typeof starbaseRollup>["outcomes"],
  lastClosure?: string,
  headline = ship.headline,
) {
  return starbaseRollup(
    {
      ...tracker,
      previousOutcomes,
      outcomeItems: [
        { key: "one", reference: "WEB-1", phase: "started" },
        { key: "two", reference: "WEB-2", phase, lastClosure },
      ],
    },
    [{ ...ship, headline }],
  );
}

test("a non-leading outcome follows the captain once and is bound to the issue", () => {
  const first = publish("started");
  for (const [phase, label] of [
    ["completed", "Completed"],
    ["canceled", "Cancelled"],
    ["duplicate", "Marked duplicate"],
  ] as const) {
    const next = publish(phase, first.outcomes);
    expect(next.headline).toBe(ship.headline);
    expect(next.body).toBe(label + " WEB-2.");
    expect(next.bindings.dependencies).toContain("two");
    expect(publish(phase, next.outcomes).body).toBe("");
    const reopened = publish("started", next.outcomes, "event");
    expect(reopened.body).toBe("Reopened WEB-2.");
    expect(publish("started", reopened.outcomes, "event").body).toBe("");
  }
});
test("a close and reopen between checks survives condensation without repeating history", () => {
  const first = publish("started");
  const pending = publish("started", first.outcomes, "event", "Busy ".repeat(60).trim());
  expect(pending.phase).toBe("condensed");
  expect(pending).toMatchObject({
    body: "More updates in Issues.",
    bindings: { dependencies: [] },
    reported: false,
    deferred: true,
  });
  const displayed = publish("started", pending.outcomes, "event");
  expect(displayed.body).toBe("Closed and reopened WEB-2.");
  expect(publish("started", displayed.outcomes, "event").body).toBe("");
  expect(publish("completed").body).toBe("");
});

test("newly visible issues do not replay history and source overflow defers a transition", () => {
  const joined = publish("completed", {});
  expect(joined.body).toBe("");
  const first = publish("started");
  const input = {
    ...tracker,
    previousOutcomes: first.outcomes,
    outcomeItems: [{ key: "two", reference: "WEB-2", phase: "completed" }],
  };
  const full = starbaseRollup(input, [
    { ...ship, dependencies: Array.from({ length: 128 }, (_, i) => String(i)) },
  ]);
  expect(full.body).toBe("More updates in Issues.");
  expect(full.headline).toBe(ship.headline);
  const restored = publish("completed", full.outcomes);
  expect(restored.body).toBe("Completed WEB-2.");
  expect(publish("canceled", restored.outcomes).body).toBe("Cancelled WEB-2.");
  const outage = starbaseRollup({ ...input, phase: "unavailable" }, []);
  expect(outage.phase).toBe("unavailable");
  expect(outage.deferred).toBe(false);
  expect(outage.body).toBe(tracker.body);
  expect(outage.outcomes.two).toEqual(first.outcomes.two);
});

test("a recovery read without a publication baseline cannot replay a withdrawn outcome", () => {
  const snapshot = publish("completed", publish("started").outcomes);
  const recovered = publish("completed");
  expect(recovered.body).toBe("");
  expect(snapshot.body).toBe("Completed WEB-2.");
  expect(publish("completed", snapshot.outcomes).reported).toBe(false);
});

test("reserving the notice does not acknowledge a displaced line", () => {
  const input = {
    ...tracker,
    previousOutcomes: publish("started").outcomes,
    outcomeItems: [
      { key: "one", reference: "WEB-1", phase: "completed" },
      { key: "two", reference: "WEB-2", phase: "completed" },
    ],
  };
  const pending = starbaseRollup(input, [{ ...ship, headline: "Busy ".repeat(58).trim() }]);
  expect(pending.outcomes).toEqual(input.previousOutcomes);
  expect(pending.headline).toBe("Updates available.");
  expect(pending.tracker).toBe(false);
  expect(pending.bindings).toEqual({ dependencies: [] });
  expect(pending.body).toBe("More updates in Issues.");
  const displayed = starbaseRollup({ ...input, previousOutcomes: pending.outcomes }, [ship]);
  expect(displayed.body).toBe("Completed WEB-1. Completed WEB-2.");
  expect(starbaseRollup({ ...input, previousOutcomes: displayed.outcomes }, [ship]).body).toBe("");
});
