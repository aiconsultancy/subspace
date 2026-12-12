// The Movies and Business boards: columns at each width, no sideways
// overflow, words per universe, the outcome selectors behind Dailies,
// Delivery and the standup, scrolling, status fades, and Space unchanged.

import assert from "node:assert/strict";
import { test } from "node:test";

import { keyDelta, createBoardScroll, wheelDelta } from "../src/board-scroll.js";
import { createNavigator, fleetTier } from "../src/camera.js";
import { describeTier } from "../src/effects.js";
import { crewPanel, fleetPanel, shipPanel } from "../src/inspector.js";
import { DAY_MS, HOUR_MS, countSince, countText, hourly, memberSpans, outcomesOf, spans, standup } from "../src/outcomes.js";
import { wrapText } from "../src/overlay.js";
import { fleetBusy, officerLine, shipCounts } from "../src/model.js";
import { answering, boardTier, columnsFor, gridLayout, landscapeEntry, memberWhat, tookAgo, tookParts } from "../src/scene/board.js";
import { createFades } from "../src/scene/business/parts.js";
import { boardMemory, buildTier, composeFrame } from "../src/scene/index.js";
import { createBoardHost } from "../src/board-host.js";
import { statusWord, universeOf } from "../src/universe.js";
import { loadedState, NOW } from "./fixtures.js";

const production = fleetTier("example");
const set = { ...production, level: 1, ship: "galactica" };
const runner = { ...set, level: 2, crew: "starbuck" };
const BOARDS = ["movies", "business"];
const WIDTHS = [320, 360, 520, 700, 900, 1100, 1500];

/** The Fleets tier's entries: the sample fleet answering, and one that never answers. */
const fleetsOf = (state) => [
  { id: "example", name: "example-fleet", entry: { endpoint: "https://fleet.example.com" }, state, connection: { status: "live" } },
  { id: "down", name: "down-fleet", entry: { endpoint: "https://down.example.com" }, state: { fleet: null, ships: {} }, connection: { status: "unreachable" } },
];

const columnsOf = (hits, kind) => new Set(hits.filter((hit) => hit.kind === kind && hit.rect).map((hit) => Math.round(hit.rect[0]))).size;

test("columnsFor picks the first step the width reaches, and one column below them all", () => {
  const steps = [[960, 4], [520, 2], [0, 1]];
  assert.equal(columnsFor(1200, steps), 4);
  assert.equal(columnsFor(960, steps), 4);
  assert.equal(columnsFor(959, steps), 2);
  assert.equal(columnsFor(520, steps), 2);
  assert.equal(columnsFor(519, steps), 1);
  assert.equal(columnsFor(100, [[720, 2]]), 1);
});

test("gridLayout fills rows left to right and sizes each row by its tallest cell", () => {
  const heights = [40, 80, 60];
  const { rects, cellW, bottom } = gridLayout(10, 20, 210, 3, 2, 10, (i) => heights[i]);
  assert.equal(cellW, 100);
  assert.deepEqual(rects[0], [10, 20, 100, 80]);
  assert.deepEqual(rects[1], [120, 20, 100, 80]);
  assert.deepEqual(rects[2], [10, 110, 100, 60]);
  assert.equal(bottom, 170);
});

test("Movies sets go from two columns to one, and Business teams from four to two to one", async () => {
  const state = await loadedState();
  const sets = (W) => columnsOf(buildTier(production, { ...state, universe: "movies", W, H: 800, now: NOW }).hits, "ship");
  const teams = (W) => columnsOf(buildTier(production, { ...state, universe: "business", W, H: 800, now: NOW }).hits, "ship");
  assert.equal(sets(1500), 2);
  assert.equal(sets(900), 2);
  assert.equal(sets(700), 1);
  assert.equal(sets(360), 1);
  assert.equal(teams(1500), 4);
  assert.equal(teams(1100), 4);
  assert.equal(teams(900), 2);
  assert.equal(teams(700), 2);
  assert.equal(teams(500), 1);
  assert.equal(teams(360), 1);
});

test("no board tier draws or takes clicks past the stage's sides at any width", async () => {
  const state = await loadedState();
  for (const universe of BOARDS) {
    for (const W of WIDTHS) {
      const ctx = { ...state, universe, W, H: 700, now: NOW };
      for (const selection of [{ ...production, level: -1 }, production, set, runner]) {
        const list = buildTier(selection, { ...ctx, fleets: fleetsOf(state) });
        const where = `${universe} level ${selection.level} at ${W}px`;
        for (const item of list.items) {
          if (item.k === "rrect") assert.ok(item.x >= -0.5 && item.x + item.w <= W + 0.5, `${where}: card ${item.x}+${item.w}`);
          if (item.k === "text" && item.max && item.align === "left") assert.ok(item.x + item.max <= W + 0.5, `${where}: text "${item.s}"`);
        }
        for (const hit of list.hits) if (hit.rect) assert.ok(hit.rect[0] >= -0.5 && hit.rect[0] + hit.rect[2] <= W + 0.5, `${where}: hit ${hit.id}`);
        assert.ok(Number.isFinite(list.extent) && list.extent > 0, `${where}: extent`);
      }
    }
  }
});

test("board cards have even borders: no thin side stripes", async () => {
  const state = await loadedState();
  for (const universe of BOARDS) {
    for (const selection of [{ ...production, level: -1 }, production, set, runner]) {
      const items = buildTier(selection, { ...state, universe, W: 1200, H: 700, now: NOW, fleets: fleetsOf(state) }).items;
      const stripes = items.filter((item) => item.k === "rrect" && item.fill && Math.min(item.w, item.h) <= 6 && Math.max(item.w, item.h) >= 40 && item.h > item.w);
      assert.deepEqual(stripes, [], `${universe} level ${selection.level}`);
    }
  }
});

test("every set, team, runner and engineer on a board is reachable from the inspector", async () => {
  const state = await loadedState();
  for (const universe of BOARDS) {
    const ctx = { ...state, universe, W: 1200, H: 700, now: NOW };
    const model = { ...state, now: NOW, universe };
    const fleetHtml = fleetPanel(model);
    for (const hit of buildTier(production, ctx).hits) {
      if (hit.kind === "ship" || hit.kind === "crew") assert.match(fleetHtml, new RegExp(`data-go="ship" data-ship="${hit.ship}"`), `${universe}: ${hit.id}`);
    }
    for (const hit of buildTier(set, ctx).hits.filter((entry) => entry.kind === "crew")) {
      assert.match(shipPanel(model, set.ship), new RegExp(`data-go="crew" data-ship="${hit.ship}" data-crew="${hit.crew}"`), `${universe}: ${hit.id}`);
    }
    const landscape = { ...ctx, fleets: fleetsOf(state) };
    const fleetHits = buildTier({ ...production, level: -1 }, landscape).hits.filter((hit) => hit.kind === "fleet");
    assert.deepEqual(fleetHits.map((hit) => hit.id), ["fleet:example", "fleet:down"], `${universe}: a target per fleet, answering or not`);
  }
});

test("status words and terms follow the universe; Space keeps its own", () => {
  const states = ["running", "queued", "idle", "uncertain", "unreachable"];
  assert.deepEqual(states.map((state) => statusWord("movies", state)), ["Rolling", "Standby", "Idle", "Uncertain", "Unavailable"]);
  assert.deepEqual(states.map((state) => statusWord("business", state)), ["In progress", "Waiting", "Idle", "Needs a look", "Unavailable"]);
  assert.deepEqual(states.map((state) => statusWord("space", state)), ["Running", "Queued", "Idle", "Uncertain", "Unavailable"]);
  assert.equal(statusWord("movies", "completed"), "Completed", "words a universe does not name fall back to the plain label");
  assert.equal(universeOf("movies").terms.timeline, "Dailies");
  assert.equal(universeOf("movies").terms.subagents, "Stand-ins");
  assert.equal(universeOf("business").terms.timeline, "Delivery");
  assert.equal(universeOf("business").terms.subagents, "Helpers");
  assert.equal(universeOf("business").terms.next, "Up next");
  assert.equal(universeOf("business").terms.look, "Needs a look");
  assert.equal(universeOf("space").terms.queued, "Queued");
  assert.equal(universeOf("unknown").terms, universeOf("space").terms);
});

test("crew words reach the inspector and the screen-reader sentence in each board", async () => {
  const state = await loadedState();
  const member = state.ships.galactica.crewMembers.find((entry) => entry.id === "gaeta");
  assert.equal(member.activity, "running", "the fixture's Gaeta is at work");
  const gaeta = { ...set, level: 2, crew: "gaeta" };
  assert.match(describeTier(state.fleet, state.ships, gaeta, "movies"), /: rolling,/);
  assert.match(describeTier(state.fleet, state.ships, gaeta, "business"), /: in progress,/);
  assert.match(crewPanel({ ...state, now: NOW, universe: "business" }, "galactica", "gaeta"), /In progress/);
});

const task = (id, status, finishedAt, extra = {}) => ({ id, status, title: id, finishedAt, startedAt: finishedAt - 10 * 60e3, ...extra });
const context = (project, recent, extra = {}) => ({ project, recent, recentCount: recent.length, current: null, queued: [], queuedCount: 0, ...extra });

test("outcomes are merged across contexts once each, newest first", () => {
  const shared = task("t1", "completed", NOW - 3 * HOUR_MS);
  const member = { contexts: [context("a", [shared, task("t2", "completed", NOW - HOUR_MS)]), context("b", [shared, task("t3", "abandoned", NOW - 2 * HOUR_MS)])] };
  assert.deepEqual(outcomesOf(member).map(({ task: entry }) => entry.id), ["t2", "t3", "t1"]);
  assert.equal(outcomesOf(member), outcomesOf(member), "memoized per member");
});

test("countSince marks a count that retention may cut short", () => {
  const recent = Array.from({ length: 8 }, (_, i) => task(`t${i}`, "completed", NOW - (i + 1) * HOUR_MS));
  const full = { contexts: [context("a", recent, { recentCount: 20 })] };
  assert.deepEqual(countSince([full], NOW - DAY_MS, NOW), { count: 8, more: true });
  assert.equal(countText(countSince([full], NOW - DAY_MS, NOW)), "8+");
  assert.deepEqual(countSince([full], NOW - 3.5 * HOUR_MS, NOW), { count: 3, more: false }, "older outcomes lie outside the window");
  const all = { contexts: [context("a", recent)] };
  assert.equal(countText(countSince([all], NOW - DAY_MS, NOW)), "8");
});

test("hourly buckets outcomes for Delivery, oldest first, with failed and unconfirmed apart", () => {
  const member = {
    contexts: [context("a", [task("a", "completed", NOW - 30 * 60e3), task("b", "completed", NOW - 90 * 60e3), task("c", "abandoned", NOW - 95 * 60e3), task("d", "uncertain", NOW - 11.5 * HOUR_MS), task("e", "completed", NOW - 13 * HOUR_MS)])],
  };
  const { buckets, more } = hourly([member], NOW);
  assert.equal(more, false);
  assert.equal(buckets.length, 12);
  assert.deepEqual(buckets[11], { done: 1, abandoned: 0, uncertain: 0 });
  assert.deepEqual(buckets[10], { done: 1, abandoned: 1, uncertain: 0 });
  assert.deepEqual(buckets[0], { done: 0, abandoned: 0, uncertain: 1 });
  assert.equal(buckets.reduce((sum, bucket) => sum + bucket.done, 0), 2, "the 13-hour-old outcome is out of the window");
});

test("spans clip outcomes to the window and run live tasks until now", () => {
  const old = task("old", "completed", NOW - 2 * DAY_MS);
  const edge = task("edge", "completed", NOW - 11.9 * HOUR_MS, { startedAt: NOW - 13 * HOUR_MS });
  const live = { id: "live", status: "running", startedAt: NOW - HOUR_MS };
  const from = NOW - 12 * HOUR_MS;
  const result = spans([{ task: old }, { task: edge }, { task: live, live: true }], from, NOW);
  assert.deepEqual(result.map((span) => [span.task.id, span.t0, span.t1, span.live]), [
    ["edge", from, edge.finishedAt, false],
    ["live", live.startedAt, NOW, true],
  ]);
});

test("memberSpans lays every member's outcomes and work in flight on one window", () => {
  const live = { id: "live", status: "running", startedAt: NOW - HOUR_MS };
  const a = { contexts: [context("a", [task("a1", "completed", NOW - 2 * HOUR_MS)], { current: live })] };
  const b = { contexts: [context("b", [task("b1", "abandoned", NOW - 3 * HOUR_MS), task("old", "completed", NOW - 2 * DAY_MS)])] };
  const from = NOW - 12 * HOUR_MS;
  assert.deepEqual(memberSpans([a, b], from, NOW).map((span) => [span.task.id, span.project, span.live]), [["a1", "a", false], ["live", "a", true], ["b1", "b", false]]);
  assert.deepEqual(memberSpans([], from, NOW), []);
});

test("an officer's line and a fleet's busy crew read the same on every board", async () => {
  const state = await loadedState();
  const admiral = { ...state.fleet.admiral, model: "model-x", transport: "irc", activity: "running", queue: {} };
  assert.equal(officerLine(admiral, 3), "model-x · irc · Delegating 3 tasks");
  assert.equal(officerLine(admiral, 1, { transport: false }), "model-x · Delegating 1 task");
  assert.equal(officerLine({ ...admiral, model: null, backend: "opencode", transport: null }, 0), "opencode · Running a job");
  const busy = fleetBusy(state.fleet, state.ships);
  assert.ok(busy > 0);
  assert.equal(busy, state.fleet.ships.reduce((sum, ship) => sum + shipCounts(ship, state.ships[ship.id]).busy, 0));
  assert.equal(fleetBusy({ ships: [] }, {}), 0);
});

test("tookParts and tookAgo say how long an outcome took and how long ago it ended, as far as known", () => {
  const done = task("t", "completed", NOW - HOUR_MS);
  assert.deepEqual(tookParts(done, NOW), { took: "10m", ago: "1h 00m ago" });
  assert.equal(tookAgo(done, NOW), "10m · 1h 00m ago");
  assert.deepEqual(tookParts({ id: "x", status: "abandoned" }, NOW), { took: null, ago: null });
  assert.equal(tookAgo({ id: "x", status: "abandoned" }, NOW), "");
});

test("memberWhat says the issue, what waits in the board's words, or the state", () => {
  const issues = { workIssue: () => ({ id: "FLT-9" }) };
  const running = { state: "running" };
  const queued = { state: "queued", queuedCount: 2 };
  assert.deepEqual(memberWhat({ universe: "movies", issues }, {}, running), { text: "FLT-9", tone: "accent" });
  assert.deepEqual(memberWhat({ universe: "business" }, {}, running), { text: "In progress", tone: "accent" });
  assert.deepEqual(memberWhat({ universe: "movies" }, {}, queued), { text: "2 queued", tone: "yellow" });
  assert.deepEqual(memberWhat({ universe: "business" }, {}, queued), { text: "2 waiting", tone: "yellow" });
  assert.deepEqual(memberWhat({ universe: "business" }, {}, { state: "idle" }), { text: "Idle", tone: "muted" });
});

test("boardTier sends each tier to its renderer, and a missing fleet, ship or member to the empty board", async () => {
  const state = await loadedState();
  const calls = [];
  const tier = boardTier({
    fleet: () => calls.push("fleet"),
    ship: (list, ctx, ship) => calls.push(`ship ${ship.id}`),
    member: (list, ctx, ship, member) => calls.push(`member ${ship.id} ${member.id}`),
    reading: "Reading…",
  });
  const list = () => ({ calls: [], rrect() {}, text(...args) { this.calls.push(args[0]); } });
  const ctx = { ...state, W: 900, H: 600, now: NOW };
  tier(list(), ctx, production);
  tier(list(), ctx, set);
  tier(list(), ctx, runner);
  assert.deepEqual(calls, ["fleet", "ship galactica", "member galactica starbuck"]);
  const empty = list();
  tier(empty, { ...ctx, fleet: null }, production);
  assert.ok(empty.calls.includes("Fleet Console"), "no fleet: the empty board");
  const reading = list();
  tier(reading, { ...ctx, ships: {} }, runner);
  assert.ok(reading.calls.includes("Reading…"), "a member whose crew is still being read");
  assert.equal(calls.length, 3);
});

test("a landscape entry carries its host and status lines, and the boards count who answers from the entries", async () => {
  const state = await loadedState();
  const entries = fleetsOf(state).map((fleet) => landscapeEntry(fleet, "movies"));
  assert.match(entries[0].host, / · Stargate /);
  assert.equal(entries[1].host, "https://down.example.com");
  assert.equal(entries[1].statusTone, "red");
  assert.equal(answering(entries), "1 of 2 answering");
});

test("standup sorts the team's work into done, in progress, up next and needs a look", () => {
  const current = { id: "now", status: "running", startedAt: NOW - HOUR_MS };
  const unsure = { id: "unsure", status: "uncertain", startedAt: NOW - HOUR_MS };
  const one = { contexts: [context("a", [task("done", "completed", NOW - HOUR_MS), task("failed", "abandoned", NOW - 2 * HOUR_MS), task("stale", "completed", NOW - DAY_MS)], { current, queued: [{ id: "q1" }], queuedCount: 3 })] };
  const two = { contexts: [context("b", [], { current: unsure })] };
  const board = standup([one, two], NOW);
  assert.deepEqual(board.done.map((entry) => entry.task.id), ["done"]);
  assert.deepEqual(board.doing.map((entry) => entry.task.id), ["now"]);
  assert.deepEqual(board.next.map((entry) => entry.task.id), ["q1"]);
  assert.equal(board.queued, 3, "the queue's full length, not only the tasks it lists");
  assert.deepEqual(board.look.map((entry) => entry.task.id).sort(), ["failed", "unsure"]);
  assert.equal(board.look.find((entry) => entry.task.id === "unsure").member, two);
});

test("wrapText breaks at spaces and leaves the rest on the last line for the fit to cut", () => {
  const width = (text) => text.length;
  assert.deepEqual(wrapText("one two three", 20, 2, width), ["one two three"]);
  assert.deepEqual(wrapText("one two three four", 8, 2, width), ["one two", "three four"]);
  assert.deepEqual(wrapText("one two three four five", 8, 2, width), ["one two", "three four five"]);
  assert.deepEqual(wrapText("unbreakableword next", 5, 3, width), ["unbreakableword", "next"]);
  assert.deepEqual(wrapText("", 5, 2, width), []);
});

test("board scrolling keeps an offset per tier, within the tier's height, and brings a focused card into view", () => {
  assert.equal(keyDelta("ArrowDown", 600), 48);
  assert.equal(keyDelta("PageUp", 600), -540);
  assert.equal(keyDelta("End", 600), Infinity);
  assert.equal(keyDelta("ArrowLeft", 600), null, "nothing scrolls sideways");
  assert.equal(wheelDelta({ deltaY: 3, deltaMode: 1 }, 600), 48);
  const scroll = createBoardScroll();
  const tall = { extent: 1000, view: 600, room: 400, interactive: true, hits: [{ id: "ship:far", rect: [0, 900, 100, 80] }] };
  scroll.afterFrame(tall, set, null);
  assert.equal(scroll.overflows(), true);
  assert.equal(scroll.by(set, -10), false, "cannot scroll above the top");
  assert.equal(scroll.by(set, 100), true);
  assert.equal(scroll.offset(set, 400), 100);
  assert.equal(scroll.offset(set, 60), 60, "a read stays within the room the scene gives");
  assert.equal(scroll.offset(runner, 400), 0, "each tier keeps its own offset");
  scroll.by(set, Infinity);
  assert.equal(scroll.offset(set, Infinity), 400, "stops at the tier's foot");
  scroll.by(set, -Infinity);
  assert.equal(scroll.afterFrame(tall, set, "ship:far"), true);
  assert.equal(scroll.offset(set, 400), 396, "the focused card sits a margin above the view's foot");
  scroll.afterFrame({ ...tall, room: 0 }, set, null);
  assert.equal(scroll.overflows(), false, "a tier that fits has nothing to scroll");
  assert.equal(scroll.by(set, 100), false);
  scroll.reset();
  assert.equal(scroll.offset(set, 400), 0);
});

test("status fades start on a change, not on first sight, and never under reduced motion", () => {
  const fades = createFades();
  assert.equal(fades.alpha("a", "idle", 1000, false), 1);
  assert.equal(fades.alpha("a", "idle", 1100, false), 1);
  assert.equal(fades.alpha("a", "running", 2000, false), 0);
  assert.equal(fades.alpha("a", "running", 2200, false), 0.5);
  assert.equal(fades.alpha("a", "running", 2400, false), 1);
  assert.equal(fades.alpha("b", "idle", 0, true), 1);
  assert.equal(fades.alpha("a", "queued", 3000, true), 1);
});

test("a status fade lives in the board's memory: none leaks between memories, and none without one", async () => {
  const state = await loadedState();
  assert.equal(boardMemory("space"), null);
  assert.equal(boardMemory("movies"), null);
  const first = boardMemory("business");
  assert.notEqual(first.fades, boardMemory("business").fades, "a new memory each time");
  const ctx = (memory, ships) => ({ ...state, ships, universe: "business", W: 1200, H: 700, now: NOW, reduced: false, anim: 5000, memory });
  const busy = state.ships;
  const calm = Object.fromEntries(Object.entries(state.ships).map(([id, detail]) => [id, { ...detail, crewMembers: detail.crewMembers.map((member) => ({ ...member, activity: "idle", contexts: (member.contexts ?? []).map((context) => ({ ...context, activity: "idle", current: null })) })) }]));
  buildTier(set, ctx(first, busy));
  assert.equal(buildTier(set, ctx(first, calm)).animated, true, "a status that changed fades in with the memory that saw it");
  assert.equal(buildTier(set, ctx(boardMemory("business"), calm)).animated, false, "a fresh memory sees it for the first time");
  assert.equal(buildTier(set, ctx(undefined, calm)).animated, false, "no memory, no fade");
  assert.equal(composeFrame({ sel: set, warp: null }, ctx(first, busy), 0, 0.016).layers[0].items, composeFrame({ sel: set, warp: null }, ctx(first, busy), 0, 0.016).layers[0].items, "the paper is kept per stage size");
});

test("the board host takes the wheel only when the board scrolls, never in Space", () => {
  const stage = { style: { setProperty: (name, value) => (stage.foot = value) }, getBoundingClientRect: () => ({ bottom: 600 }) };
  const footer = [{ getBoundingClientRect: () => ({ top: 560, height: 30 }) }, { getBoundingClientRect: () => ({ top: 570, height: 0 }) }];
  let universe = "movies";
  let renders = 0;
  const host = createBoardHost({ stage, footer, universe: () => universe, selection: () => set, busy: () => false, requestRender: () => (renders += 1) });
  host.measure();
  assert.equal(stage.foot, "48px", "from the highest footer element to the stage's foot, with room above");
  assert.equal(host.context().foot, 48);
  assert.equal(host.scrollBy(40), false, "nothing to scroll yet");
  host.afterFrame({ space: false, extent: 900, view: 552, room: 348, interactive: true, hits: [] }, null);
  assert.equal(host.scrollBy(40), true);
  assert.equal(renders, 1);
  assert.equal(host.context().scroll(set, 348), 40);
  assert.equal(host.scrollBy(-100), true, "scrolling back to the top is the board's");
  assert.equal(host.scrollBy(-100), false, "past the top the page scrolls on");
  host.afterFrame({ space: false, extent: 400, view: 552, room: 0, interactive: true, hits: [] }, null);
  assert.equal(host.scrollBy(40), false, "a tier that fits leaves the page its wheel");
  universe = "space";
  host.reset();
  host.measure();
  assert.equal(host.context().foot, 0);
  assert.equal(host.context().memory, null);
  assert.equal(host.scrollBy(40), false);
});

test("Movies frames keep animating only while a lamp is rolling; Business frames rest", async () => {
  const state = await loadedState();
  for (const reduced of [false, true]) {
    const frameOf = (universe, selection) => {
      const nav = createNavigator({ board: () => universeOf(universe).board, reduced: () => reduced });
      nav.jump(selection, 0);
      return composeFrame(nav.state, { ...state, universe, W: 1200, H: 700, now: NOW, reduced, anim: 5000 }, 5000, 0.016);
    };
    assert.equal(frameOf("movies", set).animated, !reduced, "Galactica has a runner rolling");
    assert.equal(frameOf("movies", { ...set, ship: "resolute" }).animated, false, "nothing rolls on an unavailable set");
    assert.equal(frameOf("business", set).animated, false);
    assert.ok(frameOf("business", set).extent > 0);
  }
});

test("Space frames are unchanged: no paper, no extent, and ambient motion unless reduced", async () => {
  const state = await loadedState();
  for (const reduced of [false, true]) {
    const nav = createNavigator({ board: () => universeOf("space").board, reduced: () => reduced });
    nav.jump(production, 0);
    const frame = composeFrame(nav.state, { ...state, universe: "space", W: 900, H: 600, now: NOW, reduced }, 500, 0.016);
    assert.equal(frame.space, true);
    assert.equal(frame.animated, !reduced);
    assert.equal(frame.extent, 0);
  }
});

test("the toolbar counts the open set or team on a board, and the whole fleet in Space", async () => {
  const { statsHtml } = await import("../src/chrome.js");
  const state = await loadedState();
  const text = (selection, universe) => statsHtml(state.fleet, state.ships, selection, NOW, universe).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.match(text(set, "space"), /^Ships 4\/5 Crew busy \d+\/\d+ Queued \d+/);
  assert.equal(text(set, "space"), text(production, "space"));
  assert.match(text(set, "movies"), /^Runners busy \d+\/5 Queued \d+ Takes today \d+\+?/);
  assert.match(text(set, "business"), /^Engineers busy \d+\/5 Waiting \d+ Done today \d+\+?/);
  assert.match(text(runner, "business"), /Up next \d+ Done, 24h \d+\+? Helpers \d+$/);
  assert.equal(text({ ...set, ship: "resolute" }, "movies"), "Set Unavailable");
});

test("a board's content ends above its footer band for the tier stack and hints, at scroll 0 and at the end", async () => {
  const state = await loadedState();
  const bottomOf = (item) => (item.k === "rrect" ? item.y + item.h : item.k === "text" ? item.y + (item.lines - 1) * item.lh : -Infinity);
  for (const universe of BOARDS) {
    for (const [W, H, foot] of [[1100, 800, 44], [700, 600, 44], [360, 640, 84], [1100, 300, 44]]) {
      for (const selection of [{ ...production, level: -1 }, production, set, runner]) {
        for (const scroll of [0, Infinity]) {
          const nav = createNavigator({ board: () => universeOf(universe).board, reduced: () => true });
          nav.jump(selection, 0);
          const ctx = { ...state, universe, W, H, foot, now: NOW, reduced: true, fleets: fleetsOf(state), scroll: (selected, room) => Math.min(scroll, room) };
          const frame = composeFrame(nav.state, ctx, 1000, 0.016);
          const view = H - foot;
          assert.equal(frame.view, view);
          assert.equal(frame.room, Math.max(0, frame.extent - view), `${universe}: the room the scene gives the scroll`);
          const where = `${universe} level ${selection.level} at ${W}x${H}, scrolled ${scroll ? "to the end" : "to the top"}`;
          const tier = frame.layers.find((layer) => layer.items.some((item) => item.k === "text"));
          const fits = frame.extent <= view;
          if (scroll === Infinity || fits) {
            for (const item of tier.items) assert.ok(bottomOf(item) + tier.transform.ty <= view + 0.5, `${where}: ${item.k} "${item.s ?? ""}" under the band`);
          }
          if (!fits) {
            const [thumb] = frame.layers.at(-1).items;
            assert.equal(thumb.x, W - 7, `${where}: a scroll thumb`);
            assert.ok(thumb.y + thumb.h <= view, `${where}: the thumb stays above the band`);
          }
        }
      }
    }
  }
});

test("officerView shows an officer once, and nothing they last said as live when their ship does not answer", async () => {
  const { officerView, ifAnswering, UNKNOWN } = await import("../src/scene/board.js");
  const officer = { name: "Lead", activity: "running", since: NOW - 60e3, model: "model-x", transport: "irc", queue: { running: 1 } };
  assert.deepEqual(officerView(officer, { busy: 2, ship: { available: true } }), { name: "Lead", state: "running", since: NOW - 60e3, queue: { running: 1 }, line: "model-x · irc · Delegating 2 tasks" });
  assert.deepEqual(officerView(officer, { busy: 2, ship: { available: false }, transport: false }), { name: "Lead", state: "unreachable", since: null, queue: null, line: "model-x · Not answering" });
  assert.equal(officerView({ ...officer, queue: undefined }).queue.running, undefined, "an admiral without a queue reads as an empty one");
  assert.equal(ifAnswering({ available: false }, () => "3"), UNKNOWN);
  assert.equal(ifAnswering({ available: true }, () => "3"), "3");
});
