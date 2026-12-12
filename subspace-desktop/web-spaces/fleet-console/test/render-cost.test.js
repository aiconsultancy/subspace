import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { overlaySignature } from "../src/overlay.js";
import { createBatcher, createInstances, ringPieces, ringSplit, sweepBounds, SHAPE_FLOATS } from "../src/gl/batches.js";
import { buildTier, composeFrame } from "../src/scene/index.js";
import { createNavigator, TOP } from "../src/camera.js";
import { createFrameStats, createPerfToggle, createRing, hudLines, isPerfToggleKey } from "../src/perf.js";
import { universeOf } from "../src/universe.js";
import { production } from "./board-helpers.js";
import { loadedState, NOW } from "./fixtures.js";

async function context(overrides = {}) {
  const state = await loadedState();
  return { W: 1000, H: 640, now: NOW, clock: NOW, anim: 1000, reduced: false, dark: true, fleet: state.fleet, ships: state.ships, packets: [], unavailableSince: state.unavailableSince, hover: null, issues: null, ...overrides };
}

function landedNav() {
  const nav = createNavigator({ start: 0 });
  nav.tick(5000);
  return nav;
}

test("the overlay signature ignores motion that has no text, and sees every text change", async () => {
  const nav = landedNav();
  const ctx = await context();
  const a = overlaySignature(composeFrame(nav.state, ctx, 9000, 0.016));
  // The sweep, orbits and dashes move with animation time; labels do not.
  const b = overlaySignature(composeFrame(nav.state, { ...ctx, anim: 4321 }, 9500, 0.016));
  assert.equal(a, b, "ambient animation alone does not redraw the labels");
  const hovered = overlaySignature(composeFrame(nav.state, { ...ctx, hover: "ship:galactica" }, 9000, 0.016));
  assert.equal(hovered, a, "hover changes shapes, not labels");
  const ticked = overlaySignature(composeFrame(nav.state, { ...ctx, now: NOW + 61_000 }, 9000, 0.016));
  assert.notEqual(ticked, a, "a running time ticking over redraws");
  const narrower = overlaySignature(composeFrame(nav.state, { ...ctx, W: 900 }, 9000, 0.016));
  assert.notEqual(narrower, a, "a resize redraws");
});

test("a moving camera always redraws without building a signature", async () => {
  const { camerasDiffer } = await import("../src/overlay.js");
  const at = (s, tx) => [{ s, tx, ty: 0, alpha: 1 }];
  assert.equal(camerasDiffer(null, at(1, 0)), true);
  assert.equal(camerasDiffer(at(1, 0), at(1, 0)), false);
  assert.equal(camerasDiffer(at(1, 0), at(1.01, 0)), true);
  assert.equal(camerasDiffer(at(1, 0), [...at(1, 0), ...at(2, 0)]), true);
});

test("the overlay signature changes every frame while the camera moves", async () => {
  const nav = landedNav();
  nav.go({ level: 1, ship: "galactica", crew: null }, 10_000);
  const ctx = await context();
  const first = overlaySignature(composeFrame(nav.state, ctx, 10_300, 0.016));
  const second = overlaySignature(composeFrame(nav.state, ctx, 10_316, 0.016));
  assert.notEqual(first, second);
  nav.tick(20_000);
  const settledA = overlaySignature(composeFrame(nav.state, ctx, 30_000, 0.016));
  const settledB = overlaySignature(composeFrame(nav.state, { ...ctx, anim: 999 }, 30_500, 0.016));
  assert.equal(settledA, settledB, "and stops once it lands");
});

test("an overlay redraws only when its signature changes", async () => {
  const { createOverlay } = await import("../src/overlay.js");
  let draws = 0;
  const g = {
    setTransform() {},
    clearRect() {
      draws += 1;
    },
    measureText: (text) => ({ width: text.length * 6 }),
    fillText() {},
    beginPath() {},
    roundRect() {},
    rect() {},
    arc() {},
    fill() {},
  };
  const canvas = { getContext: () => g, width: 0, height: 0 };
  const overlay = createOverlay(canvas);
  overlay.setPalette({ rgb: { fg: [1, 2, 3], strong: [1, 2, 3], muted: [1, 2, 3], accent: [1, 2, 3], select: [1, 2, 3] }, fonts: { ui: "sans-serif", mono: "monospace" } });
  overlay.resize(1000, 640, 2);
  const nav = landedNav();
  const ctx = await context();
  assert.equal(overlay.render(composeFrame(nav.state, ctx, 9000, 0.016)), true);
  // The first frame after the camera settles redraws once to learn the signature.
  assert.equal(overlay.render(composeFrame(nav.state, ctx, 9100, 0.016)), true);
  assert.equal(overlay.render(composeFrame(nav.state, { ...ctx, anim: 5000 }, 9300, 0.016)), false);
  assert.equal(overlay.render(composeFrame(nav.state, { ...ctx, now: NOW + 61_000 }, 9600, 0.016)), true);
  assert.equal(overlay.render(composeFrame(nav.state, { ...ctx, now: NOW + 61_000, anim: 7000 }, 9700, 0.016)), false);
  overlay.resize(1000, 640, 2);
  assert.equal(overlay.render(composeFrame(nav.state, { ...ctx, now: NOW + 61_000 }, 9900, 0.016)), true, "a resize clears the canvas, so it redraws");
  assert.equal(draws, 4);
});

test("big stroked rings split into tight pieces; small rings, fills and arcs stay single quads", () => {
  const ring = { k: "disk", x: 0, y: 0, r: 36, fill: null, stroke: ["line", 1], w: 1, a0: null, a1: null };
  assert.equal(ringSplit(ring, 1), true);
  assert.equal(ringSplit({ ...ring, r: 10 }, 1), false);
  assert.equal(ringSplit({ ...ring, r: 10 }, 4), true, "a small ring zoomed by the warp splits too");
  assert.equal(ringSplit({ ...ring, fill: ["pane", 1] }, 1), false);
  assert.equal(ringSplit({ ...ring, a0: 0, a1: 1 }, 1), false);
  const pieces = ringPieces({ ...ring, r: 300, w: 2 }, 1);
  const total = pieces.reduce((sum, piece) => sum + piece.span, 0);
  assert.ok(Math.abs(total - Math.PI * 2) < 1e-9, "slices cover the circle exactly once");
  const area = pieces.reduce((sum, piece) => sum + 4 * piece.hw * piece.hh, 0);
  assert.ok(area < (2 * 302) ** 2 * 0.1, `pieces cover under a tenth of the old quad (${Math.round(area)} px²)`);
  for (const piece of pieces) {
    assert.ok(piece.offset - piece.hw <= 300 * Math.cos(piece.span / 2) - 1 && piece.offset + piece.hw >= 301, "each piece holds the whole stroke");
  }
});

test("the sweep's quad hugs its wedge", () => {
  const item = { k: "sweep", x: 500, y: 300, rx: 400, ry: 260, angle: 0.3, trail: 0.72 };
  const box = sweepBounds(item);
  assert.ok(4 * box.hw * box.hh < 4 * item.rx * item.ry * 0.35, "well under the ellipse's box");
  for (let i = 0; i <= 20; i += 1) {
    const a = item.angle - (item.trail * i) / 20;
    for (const f of [0.2, 0.6, 1]) {
      const x = item.x + Math.cos(a) * item.rx * f;
      const y = item.y + Math.sin(a) * item.ry * f;
      assert.ok(Math.abs(x - box.x) <= box.hw && Math.abs(y - box.y) <= box.hh, "every wedge point is inside");
    }
  }
});

test("batching keeps painter's order, marks glowing batches and writes ring pieces as shapes", () => {
  const instances = { shape: createInstances(26), line: createInstances(17), packet: createInstances(9) };
  const zero = () => [0, 0, 0, 0];
  const build = createBatcher(instances, { rgba: (spec) => (spec ? [1, 1, 1, spec[1]] : [0, 0, 0, 0]), glowOf: (spec) => (spec ? [1, 1, 1, spec[1]] : zero()), rgb: () => [1, 1, 1] });
  const layer = {
    transform: { s: 1, tx: 0, ty: 0 },
    alpha: 1,
    items: [
      { k: "line", pts: [0, 0, 10, 0, 10, 10], closed: false, color: ["line", 1], w: 1, dash: null, dashOffset: 0, glow: null },
      { k: "disk", x: 0, y: 0, r: 40, fill: null, stroke: ["line", 1], w: 1, a0: null, a1: null, dash: [2, 4], dashOffset: 0, cap: "butt", glow: null },
      { k: "disk", x: 0, y: 0, r: 5, fill: ["pane", 1], stroke: null, w: 1, a0: null, a1: null, dash: null, dashOffset: 0, cap: "butt", glow: ["accent", 0.5] },
      { k: "text", s: "ignored" },
      { k: "packet", x: 1, y: 1, ux: 1, uy: 0, tone: "accent", len: 24, r: 3 },
    ],
  };
  const batches = build([layer]);
  assert.deepEqual(batches.map((b) => [b.kind, b.count, b.glow]), [["line", 2, false], ["shape", 9, true], ["packet", 1, true]]);
  assert.equal(instances.shape.count, 9, "eight ring pieces and one disc");
  assert.equal(instances.shape.data[5], 7, "ring pieces use their own shape type");
  assert.equal(instances.shape.data[8 * SHAPE_FLOATS + 5], 0, "the disc stays a disc");
});

test("frame statistics and the readout", () => {
  const ring = createRing(4);
  [5, 1, 3, 2, 4].forEach((v) => ring.push(v));
  assert.equal(ring.count, 4);
  assert.equal(ring.percentile(0.5), 3);
  const stats = createFrameStats();
  for (let i = 0; i < 20; i += 1) stats.frame(16 + (i % 2), 2 + (i === 19 ? 10 : 0));
  stats.overlay();
  const snapshot = stats.snapshot();
  assert.equal(snapshot.frameMedian, 17);
  assert.equal(snapshot.cpuP95, 12);
  assert.equal(snapshot.gpuMedian, null);
  stats.rates(0);
  const rates = stats.rates(1000);
  const lines = hudLines(snapshot, rates, { gpuTimer: false, level: 2, pinned: false, label: "1.25× scene", width: 1400, height: 1050, scale: 1.25, renderer: "webgl2", verdict: "ok" });
  assert.match(lines[0], /^frame 17\.0 \/ 17\.0 ms/);
  assert.match(lines[2], /not measurable here/);
  assert.match(lines[4], /level 2 · 1\.25× scene/);
  assert.match(lines[5], /1400×1050 @1\.25×/);
  assert.match(lines.at(-1), /Shift\+P hides/);
});

test("the frame-time readout: off by default, on from ?perf=1 or the setting, flipped by Shift+P", () => {
  const plain = createPerfToggle();
  assert.equal(plain.shown, false, "off by default");
  assert.equal(plain.toggle(), true, "Shift+P shows it");
  assert.equal(plain.shown, true);
  plain.setSetting(false);
  assert.equal(plain.shown, true, "reading the same setting again keeps the flip");
  assert.equal(plain.toggle(), false, "Shift+P hides it again");

  const fromSetting = createPerfToggle();
  fromSetting.setSetting(true);
  assert.equal(fromSetting.shown, true, "the setting turns it on");
  fromSetting.toggle();
  assert.equal(fromSetting.shown, false);
  fromSetting.setSetting(true);
  assert.equal(fromSetting.shown, false, "an unchanged setting does not undo Shift+P");
  fromSetting.setSetting(false);
  fromSetting.setSetting(true);
  assert.equal(fromSetting.shown, true, "a changed setting decides again");

  const forced = createPerfToggle({ forced: true });
  assert.equal(forced.shown, true, "?perf=1 shows it with the setting off");
  forced.setSetting(false);
  assert.equal(forced.shown, true);
  assert.equal(forced.toggle(), false, "Shift+P can still hide it");
});

test("only Shift+P toggles the readout", () => {
  const key = (init) => ({ shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, repeat: false, key: "", code: "", ...init });
  assert.equal(isPerfToggleKey(key({ shiftKey: true, key: "P", code: "KeyP" })), true);
  assert.equal(isPerfToggleKey(key({ shiftKey: true, key: "Π", code: "KeyP" })), true, "by physical key on other layouts");
  assert.equal(isPerfToggleKey(key({ key: "p", code: "KeyP" })), false, "plain p");
  assert.equal(isPerfToggleKey(key({ shiftKey: true, metaKey: true, key: "P", code: "KeyP" })), false, "Shift+Cmd+P is the app's");
  assert.equal(isPerfToggleKey(key({ shiftKey: true, ctrlKey: true, key: "P", code: "KeyP" })), false);
  assert.equal(isPerfToggleKey(key({ shiftKey: true, altKey: true, key: "P", code: "KeyP" })), false);
  assert.equal(isPerfToggleKey(key({ shiftKey: true, repeat: true, key: "P", code: "KeyP" })), false, "holding it does not flicker");
  assert.equal(isPerfToggleKey(key({ shiftKey: true, key: "O", code: "KeyO" })), false);
});

test("a scrolled board draws what reaches into the stage, and pulses only while a rolling lamp is in view", async () => {
  const state = await loadedState();
  const source = state.fleet.ships[0];
  const crew = state.ships.galactica.crewMembers;
  const still = (member) => ({ ...member, activity: "idle", contexts: member.contexts.map((entry) => ({ ...entry, activity: "idle", current: null })) });
  const ships = {};
  const fleetShips = [];
  for (let s = 0; s < 12; s += 1) {
    const id = `${source.id}-${s}`;
    const last = s === 11;
    const members = Array.from({ length: 8 }, (_, i) => {
      const member = { ...crew[i % crew.length], id: `${crew[i % crew.length].id}-${i}` };
      return last && i === 0 ? { ...member, activity: "running" } : still(member);
    });
    fleetShips.push({ ...source, id, name: `${source.name} ${s + 1}`, captain: { ...source.captain, activity: "idle" } });
    ships[id] = { ...state.ships.galactica, id, crewMembers: members };
  }
  const fleet = { ...state.fleet, admiral: { ...state.fleet.admiral, activity: "idle" }, ships: fleetShips };
  const ctx = (scroll) => ({ ...state, fleet, ships, universe: "movies", W: 1200, H: 700, foot: 44, now: NOW, reduced: false, anim: 5000, scroll: (selection, room) => Math.min(scroll, room) });
  const nav = createNavigator({ board: () => universeOf("movies").board, reduced: () => false });
  nav.jump(production, 0);
  const all = buildTier(production, ctx(0));
  assert.ok(all.items.length > 1500, `a big production: ${all.items.length} items`);
  const top = composeFrame(nav.state, ctx(0), 5000, 0.016);
  const drawn = top.layers.find((layer) => layer.items.some((item) => item.k === "text"));
  assert.ok(all.extent > 2.5 * 700, `${all.extent}px tall`);
  assert.ok(drawn.items.length < all.items.length / 2, `${drawn.items.length} of ${all.items.length} drawn at the top`);
  for (const item of drawn.items) if (item.k === "rrect") assert.ok(item.y < 700 + 48 && item.y + item.h > -48, "only what reaches the stage");
  assert.equal(top.animated, false, "the rolling lamp is far below");
  assert.equal(top.hits.length, all.hits.length, "every hit region is still known");
  const end = composeFrame(nav.state, ctx(Infinity), 5000, 0.016);
  assert.equal(end.animated, true, "scrolled to it, the lamp pulses");
});

test("the frame loop keeps one loop when something in the frame has already asked for the next one", () => {
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const start = main.indexOf("function frame()");
  const body = main.slice(start, main.indexOf("\n}\n", start));
  // The frame clears rafId first, so a board scrolling to a reveal mid-frame queues one through requestRender.
  assert.match(body, /^function frame\(\) \{\n  rafId = 0;/);
  assert.ok(body.includes("boardHost.afterFrame("), "the reveal runs inside the frame");
  assert.match(main, /function requestRender[^]*?if \(!rafId && !document\.hidden\) rafId = requestAnimationFrame\(frame\);/);
  // The loop's own continuation must not queue a second callback on top of it.
  const tail = body.slice(body.indexOf("boardHost.afterFrame("));
  const asks = tail.match(/requestAnimationFrame\(frame\)/g) ?? [];
  assert.equal(asks.length, 1);
  assert.ok(tail.includes("if (!rafId) rafId = requestAnimationFrame(frame);"), "the continuation is guarded");
});
