import { expect, test } from "bun:test";
import { atCutoff, observeWork, type Observation } from "../src/stores/briefing-cutoff";

const before = {
  phase: "started",
  blocked: 1,
  sortAt: 10,
  lastClosure: null,
  reopenedAt: null,
};
const late: Observation & { id: string; key: string } = {
  ...before,
  id: "issue",
  key: "original",
  phase: "unstarted",
  blocked: 0,
  sortAt: 30,
  lastClosure: "new event",
  reopenedAt: 30,
};
const tick = {
  issues: new Set(["issue"]),
  dependants: new Set<string>(),
  prior: { original: before },
};

test("a later reopen cannot change ordering, counts or history at the boundary", () => {
  const timely = { ...late, id: "timely", key: "second", sortAt: 20 };
  expect(atCutoff([timely, late], tick)).toEqual([
    { ...before, id: "issue", key: "original" },
    timely,
  ]);
  expect(atCutoff([{ ...late, key: "moved" }, timely], tick)).toEqual([timely]);
});

test("a late prerequisite cannot block work completed before the boundary", () => {
  const changedSource = { ...tick, issues: new Set<string>(), dependants: new Set(["issue"]) };
  const completed = { ...late, phase: "completed" };
  expect(atCutoff([completed], changedSource)).toEqual([completed]);
  expect(atCutoff([late], changedSource)).toEqual([{ ...late, blocked: 1 }]);
  expect(atCutoff([late], { ...changedSource, prior: {} })).toEqual([]);
});

test("the 128 observation slots favour open work without changing presentation order", () => {
  const items = Array.from({ length: 130 }, (_, i) => ({
    ...before,
    key: String(i),
    sortAt: i,
    phase: "completed",
  }));
  items[0]!.phase = "started";
  items[129]!.phase = "unstarted";
  const original = items.map((i) => i.key);
  const saved = observeWork(items);
  expect(Object.keys(saved)).toHaveLength(128);
  expect(saved["0"]?.phase).toBe("started");
  expect(saved["129"]?.phase).toBe("unstarted");
  expect(saved["128"]?.phase).toBe("completed");
  expect(saved["1"]).toBeUndefined();
  expect(saved["2"]).toBeUndefined();
  expect(items.map((i) => i.key)).toEqual(original);
});
