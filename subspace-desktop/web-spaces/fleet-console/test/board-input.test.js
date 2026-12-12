// The boards' input: what a pointer can hit on the canvas, and where the
// wheel and a focused row's reveal go on a board that scrolls.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createBoardHost } from "../src/board-host.js";
import { hitContains } from "../src/geometry.js";
import { HOUR_MS } from "../src/outcomes.js";
import { buildTier } from "../src/scene/index.js";
import { hitAt } from "../src/stage-input.js";
import { context, runner, set, task, withContexts } from "./board-helpers.js";
import { NOW } from "./fixtures.js";

test("a reel take answers along its whole arc and stroke, not only at its midpoint", async () => {
  const arc = { x: 0, y: 0, r: 100, a0: -Math.PI / 2 - 1, a1: -Math.PI / 2, w: 12 };
  const at = (angle, radius = 100) => [Math.cos(angle) * radius, Math.sin(angle) * radius];
  assert.equal(hitContains(arc, ...at(-Math.PI / 2 - 0.05)), true, "near one end");
  assert.equal(hitContains(arc, ...at(-Math.PI / 2 - 0.95)), true, "near the other");
  assert.equal(hitContains(arc, ...at(-Math.PI / 2 - 0.5, 105)), true, "within the stroke");
  assert.equal(hitContains(arc, ...at(-Math.PI / 2 - 0.5, 107)), false, "outside the stroke");
  assert.equal(hitContains(arc, ...at(-Math.PI / 2 + 0.05)), false, "past the end");
  assert.equal(hitContains(arc, ...at(-Math.PI / 2 - 1.05)), false, "before the start");
  assert.equal(hitContains(arc, 0, 0), false, "the hub");
  const wrapped = { ...arc, a0: -Math.PI / 2 - 6, a1: -Math.PI / 2 - 5 };
  assert.equal(hitContains(wrapped, ...at(-Math.PI / 2 - 5.5)), true, "an arc more than a turn back");
  assert.equal(hitContains({ x: 0, y: 0, r: 10 }, 6, 6), true, "a plain circle");
  assert.equal(hitContains({ rect: [0, 0, 10, 10] }, 5, 11), false, "a rect");

  const state = await withContexts([[context("a", [task("two-hours", "completed", NOW - HOUR_MS, { startedAt: NOW - 3 * HOUR_MS })])]]);
  const list = buildTier(runner, { ...state, universe: "movies", W: 1200, H: 900, now: NOW });
  const hit = list.hits.find((entry) => entry.id === "reel:two-hours");
  assert.ok(hit && hit.a1 - hit.a0 > 0.4, "the hit spans the take's two hours");
  for (const f of [0.1, 0.5, 0.9]) {
    const angle = hit.a0 + f * (hit.a1 - hit.a0);
    assert.equal(hitAt(list.hits, hit.x + Math.cos(angle) * hit.r, hit.y + Math.sin(angle) * hit.r)?.id, "reel:two-hours", `at ${f} of the arc`);
  }
});

test("the board's wheel goes to the page at a tier's top and foot, and a reveal waits for the board", () => {
  const stage = { style: { setProperty: () => {} }, getBoundingClientRect: () => ({ bottom: 600 }) };
  let busy = false;
  let renders = 0;
  const host = createBoardHost({ stage, footer: [], universe: () => "business", selection: () => set, busy: () => busy, requestRender: () => (renders += 1) });
  const rest = (hits = []) => ({ space: false, extent: 900, view: 500, room: 400, interactive: true, hits });
  host.afterFrame(rest(), null);
  assert.equal(host.scrollBy(-40), false, "at the top, scrolling up is the page's");
  assert.equal(host.scrollBy(40), true);
  assert.equal(host.scrollBy(Infinity), true);
  assert.equal(host.scrollBy(40), false, "at the foot, scrolling down is the page's");
  assert.equal(host.scrollBy(-40), true, "back up is the board's");
  // A transition starts: the loop feeds its frames (no room, not interactive) before the next wheel.
  busy = true;
  const moving = { space: false, extent: 0, view: 500, room: 0, interactive: false, hits: [] };
  host.afterFrame(moving, null);
  host.afterFrame(moving, null);
  assert.equal(host.scrollBy(40), true, "mid-transition over a tall tier the board holds the gesture");
  busy = false;
  host.afterFrame({ space: false, extent: 400, view: 500, room: 0, interactive: true, hits: [] }, null);
  busy = true;
  host.afterFrame(moving, null);
  assert.equal(host.scrollBy(40), false, "mid-transition from a tier that fits, the page keeps it");
  busy = false;
  host.afterFrame(rest(), null);
  host.scrollBy(-Infinity);

  // A reveal asked for during a transition is kept until the board lands.
  renders = 0;
  assert.equal(host.afterFrame(moving, "crew:galactica:starbuck"), false, "not settled while the boards move");
  assert.equal(host.context().scroll(set, 400), 0);
  assert.equal(host.afterFrame(rest([{ id: "crew:galactica:starbuck", rect: [0, 800, 100, 60] }]), "crew:galactica:starbuck"), true);
  assert.equal(host.context().scroll(set, 400), 376, "the focused card is brought into view");
  assert.equal(renders, 1);
  assert.equal(host.afterFrame({ space: true }, "ship:galactica"), true, "Space settles at once");
});
