import { expect, test } from "bun:test";
import { describeWork, sharedProjects } from "../src/channel-status-sources";

const projects = [
  { id: "p", initiativeId: "parent" },
  { id: "c", initiativeId: "child" },
];
const routes = new Map([
  ["parent", ["parent"]],
  ["child", ["child", "parent"]],
]);
const grants = [{ userId: "a", initiativeId: "parent", projectId: null }];

test("all readers must be able to see a source, including direct project members", () => {
  expect(sharedProjects(projects, routes, grants)).toEqual(projects);
  const narrow = [...grants, { userId: "b", initiativeId: null, projectId: "c" }];
  expect(sharedProjects(projects, routes, narrow)).toEqual([projects[1]!]);
  expect(
    sharedProjects(projects, routes, [
      ...narrow,
      { userId: "c", initiativeId: null, projectId: "p" },
    ]),
  ).toEqual([]);
  expect(
    sharedProjects(projects, routes, [
      ...narrow,
      { userId: "b", initiativeId: "parent", projectId: null },
    ]),
  ).toEqual(projects);
});

test("inherited initiative access does not expose a sibling project", () => {
  const members = Array.from({ length: 100 }, (_, i) => ({
    userId: String(i),
    initiativeId: i % 2 ? "child" : "parent",
    projectId: null,
  }));
  expect(sharedProjects(projects, routes, members)).toEqual([projects[1]!]);
});

test("typed outcomes have a stable fingerprint independent of chat and personal actions", () => {
  const issue = { id: "id", shipId: "ship", reference: "EX-7", phase: "started", blocked: 0 };
  const initial = describeWork([issue]);
  expect(initial.phase).toBe("started");
  const noise = { ...issue, title: "new text", version: 500, actions: ["private"] };
  expect(describeWork([noise])).toEqual(initial);
  const changed = describeWork([{ ...issue, blocked: 1 }]);
  expect(changed.fingerprint).not.toBe(initial.fingerprint);
  expect(changed.phase).toBe("blocked");
  const completed = describeWork([{ ...issue, phase: "completed" }]);
  expect(completed.phase).toBe("completed");
  expect(completed.fingerprint).not.toBe(initial.fingerprint);
  expect(describeWork([{ ...issue, phase: "duplicate" }]).headline).toBe("EX-7 is a duplicate.");
  expect(describeWork([]).phase).toBe("idle");
});

test("a completion never hides remaining or blocked work", () => {
  const current = { id: "1", shipId: "s", reference: "EX-1", phase: "started", blocked: 0 };
  const items = [current, { ...current, id: "2", phase: "completed", reference: "EX-2" }];
  expect(describeWork(items).headline).toContain("EX-1");
  const result = describeWork([...items, { ...current, id: "3", blocked: 1, reference: "EX-3" }]);
  expect(result.headline).toContain("EX-3");
  expect(result.body).toContain("1 complete");
  expect(result.body).toContain("1 in progress");
});

test("a single outcome is stated once and a reopen survives a check between snapshots", () => {
  const item = { id: "1", shipId: "s", reference: "WEB-1", phase: "started", blocked: 0 };
  const initial = describeWork([item]);
  expect(initial.body).toBe("");
  expect(describeWork([{ ...item, phase: "canceled" }]).headline).toBe("WEB-1 is cancelled.");
  const afterReopen = [{ ...item, lastClosure: "transition", reopenedAt: 200 }];
  const again = describeWork(afterReopen, 100);
  expect(again.headline).toBe("WEB-1 reopened and is in progress.");
  expect(again.fingerprint).not.toBe(initial.fingerprint);
  const later = describeWork(afterReopen, 200);
  expect(later.headline).toBe(initial.headline);
  expect(later.fingerprint).toBe(again.fingerprint);
  expect(describeWork([{ ...item, phase: "triage" }]).headline).toBe("WEB-1 is awaiting triage.");
  const multiple = describeWork(
    Array.from({ length: 500 }, (_, n) => ({
      ...item,
      id: String(n),
      shipId: String(n % 4),
      phase: n % 2 ? "started" : "completed",
    })),
  );
  expect(multiple.body).toBe("250 in progress · 250 complete");
});
