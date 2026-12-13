// What the Movies and Business boards count and claim: done work in each
// board's words, totals that retention may cut short, and nothing live from
// a team or set that stopped answering.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shipPanel } from "../src/inspector.js";
import { HOUR_MS, countSince, doneSince, hourly, moreSince, standup } from "../src/outcomes.js";
import { delivery } from "../src/scene/business/parts.js";
import { buildTier } from "../src/scene/index.js";
import { createList } from "../src/scene/list.js";
import { context, production, runner, set, task, texts, withContexts } from "./board-helpers.js";
import { loadedState, NOW } from "./fixtures.js";

test("Business done counters count completed work only; Movies takes count every outcome", async () => {
  const failed = [context("a", [task("x", "abandoned", NOW - 60e3), task("y", "uncertain", NOW - 120e3)])];
  const state = await withContexts([failed]);
  const members = state.ships.galactica.crewMembers;
  const from = NOW - HOUR_MS;
  assert.deepEqual(doneSince("business", members, from, NOW), { count: 0, more: false });
  assert.deepEqual(doneSince("movies", members, from, NOW), { count: 2, more: false });
  assert.deepEqual(countSince(members, from, NOW, "abandoned"), { count: 1, more: false });

  const { statsHtml } = await import("../src/chrome.js");
  const text = (selection, universe) => statsHtml(state.fleet, state.ships, selection, NOW, universe).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text(set, "business"), /Done today 0 /);
  assert.match(text(set, "movies"), /Takes today 2 /);
  assert.match(text(runner, "business"), /Done, 24h 0 /);
  assert.match(text(runner, "movies"), /Takes, 24h 2 /);

  const tally = (universe) => shipPanel({ ...state, now: NOW, universe, issues: { enabled: false, idsFor: () => [] } }, "galactica").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(tally("business"), / 0 Done today /);
  assert.match(tally("movies"), / 2 Takes today /);

  const fleetTexts = texts(buildTier(production, { ...state, universe: "business", W: 1200, H: 700, now: NOW }));
  assert.ok(fleetTexts.some((s) => /waiting · 0 done today$/.test(s)), "the team card");
  const teamTexts = texts(buildTier(set, { ...state, universe: "business", W: 1200, H: 700, now: NOW }));
  assert.ok(teamTexts.includes("Done 0"), "the standup's Done column agrees");
});

test("Delivery totals and standup counts are lower bounds when retention may hide outcomes", async () => {
  const recent = Array.from({ length: 8 }, (_, i) => task(`t${i}`, "completed", NOW - (i + 1) * HOUR_MS));
  const cut = [context("a", recent, { recentCount: 12 })];
  const members = [{ contexts: cut }];
  assert.equal(moreSince(members, NOW - 12 * HOUR_MS), true);
  assert.equal(moreSince(members, NOW - 3.5 * HOUR_MS), false, "the hidden ones are older than the window");
  assert.equal(standup(members, NOW).more, true);
  assert.equal(standup([{ contexts: [context("a", recent)] }], NOW).more, false, "everything is retained");

  const list = createList();
  delivery(list, { now: NOW }, 0, 0, 900, [{ label: "Team", members }]);
  assert.ok(texts(list).includes("8+"), "the Delivery total");
  const failing = [{ contexts: [context("a", [...recent.slice(0, 7), task("f", "abandoned", NOW - 8.5 * HOUR_MS)], { recentCount: 12 })] }];
  const withFailed = createList();
  delivery(withFailed, { now: NOW }, 0, 0, 900, [{ label: "Team", members: failing }]);
  assert.ok(texts(withFailed).includes("7+ · 1+ failed"));
  const exact = createList();
  delivery(exact, { now: NOW }, 0, 0, 900, [{ label: "Team", members: [{ contexts: [context("a", recent)] }] }]);
  assert.ok(texts(exact).includes("8"), "an exact total stays exact");

  const state = await withContexts([cut]);
  const team = texts(buildTier(set, { ...state, universe: "business", W: 1200, H: 700, now: NOW }));
  assert.ok(team.includes("Done 8+"), "the standup's Done column");
  assert.ok(team.includes("Needs a look 0+"), "and its Needs a look column");
  assert.ok(team.includes("In progress 0"), "work in flight is never cut short");
});

test("an unavailable team or set shows nothing it last heard as live", async () => {
  const state = await loadedState();
  const resolute = { ...set, ship: "resolute" };
  const team = buildTier(resolute, { ...state, universe: "business", W: 1200, H: 700, now: NOW });
  const pills = team.items.filter((item) => item.k === "pill").map((item) => item.s);
  assert.ok(pills.some((s) => s.startsWith("Unavailable")), "the lead's status");
  assert.ok(!pills.some((s) => s.startsWith("Idle")), pills.join(", "));
  const words = texts(team);
  assert.ok(!words.some((s) => s.includes("Waiting for work")), "no live line for the lead");
  assert.ok(words.some((s) => s.includes("Not answering")));
  assert.ok(words.includes("Queue unknown"));
  assert.ok(!words.some((s) => /^Queue \d/.test(s)), "no queue numbers");
  const slate = texts(buildTier(resolute, { ...state, universe: "movies", W: 1200, H: 700, now: NOW }));
  assert.ok(!slate.some((s) => /busy$|waiting$/.test(s)), "the set's crew and queue are unknown, not zero");
  const live = texts(buildTier(set, { ...state, universe: "business", W: 1200, H: 700, now: NOW }));
  assert.ok(!live.includes("Queue unknown"), "an available team shows its lead's queue");
});

test("an unavailable team's Delivery row and an unavailable set's Dailies lane claim nothing", async () => {
  const members = [{ contexts: [context("a", [task("d", "completed", NOW - HOUR_MS), task("x", "abandoned", NOW - 2 * HOUR_MS)])] }];
  const list = createList();
  delivery(list, { now: NOW }, 0, 0, 900, [{ label: "Team", members, available: false }]);
  assert.ok(texts(list).includes("Team"), "the label stays");
  assert.ok(texts(list).includes("—"), "a dash, not a total");
  assert.ok(!texts(list).some((s) => /^\d/.test(s)), "no number");
  const cells = list.items.filter((item) => item.k === "rrect" && item.h === 18);
  assert.equal(cells.length, 12, "every hour is there");
  assert.ok(cells.every((cell) => cell.fill === null && cell.stroke[0] === "hair"), "empty and unknown, not idle");
  assert.equal(list.items.filter((item) => item.k === "disk" && item.y > 30).length, 0, "no outcome marks below the legend");

  const state = await loadedState();
  const business = texts(buildTier(production, { ...state, universe: "business", W: 1440, H: 900, now: NOW }));
  const at = business.lastIndexOf("Resolute");
  assert.ok(at > 0 && business[at + 1] === "—", "Resolute's Delivery total in the sample");
  for (const W of [1440, 375]) {
    const movies = buildTier(production, { ...state, universe: "movies", W, H: 900, now: NOW });
    const words = texts(movies);
    const lane = words.lastIndexOf("Resolute");
    assert.equal(words[lane + 1], "Unavailable", `${W}px: Resolute's lane says it is unavailable`);
  }
});

test("every partial total reads the same: Delivery, the standup and a set's takes today", async () => {
  const recent = [...Array.from({ length: 7 }, (_, i) => task(`t${i}`, "completed", NOW - (i + 1) * 60e3)), task("f", "abandoned", NOW - 9 * 60e3)];
  const cut = [context("a", recent, { recentCount: 12 })];
  assert.deepEqual(hourly([{ contexts: cut }], NOW).more, true);
  const { takesToday } = await import("../src/scene/movies/set.js");
  assert.equal(takesToday([{ contexts: cut }], NOW), "8+ · 1+ failed", "a set's failed takes are a lower bound too");
  assert.equal(takesToday([{ contexts: [context("a", recent)] }], NOW), "8 · 1 failed");
});
