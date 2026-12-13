import assert from "node:assert/strict";
import { test } from "node:test";

import { createNavigator, fleetTier } from "../src/camera.js";
import { describeTier } from "../src/effects.js";
import { crewPanel, fleetPanel, shipPanel } from "../src/inspector.js";
import { boardRenderers, buildTier, composeFrame } from "../src/scene/index.js";
import { isSpace, statusWord, UNIVERSES, universeOf } from "../src/universe.js";
import { loadedState, NOW } from "./fixtures.js";

const CLAP_MS = UNIVERSES.movies.board.clapMs;

const production = fleetTier("example");
const set = { ...production, level: 1, ship: "galactica" };
const runner = { ...set, level: 2, crew: "starbuck" };

test("Movies keeps the same actor and runner targets, with different labels and role marks", async () => {
  const state = await loadedState();
  const context = { ...state, universe: "movies", W: 900, H: 600, now: NOW };
  const model = { ...state, now: NOW, universe: "movies" };
  assert.ok(buildTier(production, context).hits.some((hit) => hit.ship === set.ship && hit.kind === "ship"));
  assert.ok(buildTier(set, context).hits.some((hit) => hit.crew === runner.crew && hit.kind === "crew"));
  assert.ok(buildTier(set, { ...context, H: 250 }).hits.some((hit) => hit.kind === "crew"));
  assert.match(fleetPanel(model), /<h3>Director<\/h3>/);
  assert.match(shipPanel(model, set.ship), /<h3>Actor<\/h3>/);
  assert.match(shipPanel(model, set.ship), /data-go="crew" data-ship="galactica" data-crew="starbuck"/);
  assert.match(crewPanel(model, runner.ship, runner.crew), /class="meta">Runner</);
  assert.match(describeTier(state.fleet, state.ships, runner, "movies"), /^Runner Starbuck.*Escape goes back to the set\./);
});

test("Movies rolls a film strip without warp effects and uses a dissolve with reduced motion", async () => {
  const state = await loadedState();
  const ctx = { ...state, universe: "movies", W: 900, H: 600, now: NOW };
  for (const reduced of [false, true]) {
    const nav = createNavigator({ board: () => universeOf("movies").board, reduced: () => reduced });
    nav.jump(production, 0);
    nav.go(set, 0);
    const frame = composeFrame(nav.state, { ...ctx, reduced }, nav.state.warp.dur / 2, 0.016);
    assert.equal(frame.gate, null);
    assert.equal(frame.tunnel, 0);
    assert.equal(frame.velocity, 0);
    assert.equal(frame.layers.length, reduced ? 2 : 3);
    assert.equal(frame.layers[0].transform.ty === 0, reduced);
    nav.tick(nav.state.warp.dur);
    assert.ok(composeFrame(nav.state, ctx, 600, 0.016).hits.some((hit) => hit.crew === runner.crew));
  }
});


test("Business uses engineering roles and a reusable panel transition", async () => {
  const state = await loadedState();
  const context = { ...state, universe: "business", W: 900, H: 600, now: NOW };
  const model = { ...state, now: NOW, universe: "business" };
  assert.match(fleetPanel(model), /<h3>Head of engineering<\/h3>/);
  assert.match(shipPanel(model, set.ship), /<h3>Tech lead<\/h3>/);
  assert.match(crewPanel(model, runner.ship, runner.crew), /class="meta">Engineer</);
  assert.ok(buildTier(set, context).hits.some((hit) => hit.crew === runner.crew));
  for (const reduced of [false, true]) {
    const nav = createNavigator({ board: () => universeOf("business").board, reduced: () => reduced });
    assert.equal(nav.state.intro, null);
    nav.jump(production, 0);
    nav.go(set, 0);
    const frame = composeFrame(nav.state, { ...context, reduced }, nav.state.warp.dur / 2, 0.016);
    assert.equal(frame.space, false);
    assert.equal(frame.gate, null);
    assert.equal(frame.layers.length, reduced ? 3 : 4, "paper, both panels and, unless reduced, the org line");
    assert.equal(frame.layers[1].transform.ty, 0);
    assert.equal(frame.layers[1].transform.tx === 0, reduced);
    const landed = nav.state.warp.dur;
    nav.tick(landed);
    nav.go(production, landed);
    assert.equal(composeFrame(nav.state, { ...context, reduced }, landed + nav.state.warp.dur / 2, 0.016).layers.length, 3, "going back draws no line");
  }
});

test("Movies snaps the clapstick shut before rolling in, and rolls back with no clap", async () => {
  const state = await loadedState();
  const ctx = { ...state, universe: "movies", W: 900, H: 600, now: NOW, reduced: false };
  const nav = createNavigator({ board: () => universeOf("movies").board, reduced: () => false });
  nav.jump(production, 0);
  nav.go(set, 0);
  const clap = composeFrame(nav.state, ctx, CLAP_MS / 2, 0.016);
  assert.equal(clap.layers.length, 1, "only the tier being left, its clapstick closing");
  assert.equal(composeFrame(nav.state, ctx, CLAP_MS + 10, 0.016).layers.length, 3);
  const landed = nav.state.warp.dur;
  nav.tick(landed);
  nav.go(production, landed);
  assert.equal(composeFrame(nav.state, ctx, landed + 10, 0.016).layers.length, 3, "going back rolls at once");
});

test("Business headings have even borders and no accent stripe", async () => {
  const state = await loadedState();
  const context = { ...state, universe: "business", W: 900, H: 600, now: NOW };
  for (const selection of [production, set]) {
    const items = buildTier(selection, context).items;
    const stripes = items.filter((item) => item.k === "rrect" && item.w <= 6 && item.h >= 40);
    assert.deepEqual(stripes, [], `no side stripe at level ${selection.level}`);
  }
});

test("every universe has a lower-case noun and a counted crew", async () => {
  const { counted, crewCount, lower, roleLabel, shipCount, wordsFor } = await import("../src/universe.js");
  assert.equal(lower(universeOf("space").words.fleet), "fleet");
  assert.equal(lower(universeOf("movies").words.fleets), "productions");
  assert.equal(lower(universeOf("business").words.fleet), "engineering group");
  assert.equal(crewCount(1, "space"), "1 crew member");
  assert.equal(crewCount(3, "space"), "3 crew");
  assert.equal(crewCount(1, "movies"), "1 runner");
  assert.equal(crewCount(2, "business"), "2 engineers");
  assert.equal(shipCount(1, "business"), "1 team");
  assert.equal(shipCount(5, "movies"), "5 sets");
  assert.equal(counted(0, "Ship", "Ships"), "0 ships");
  assert.equal(roleLabel("crew", "space"), "Agent", "an agent without a known role is an agent in every universe");
});

test("one registry holds every universe, and anything unknown is Space", () => {
  for (const [key, universe] of Object.entries(UNIVERSES)) {
    assert.equal(universe.key, key);
    assert.equal(universeOf(key), universe);
    for (const part of ["words", "terms", "status", "glyphs", "panels"]) assert.ok(universe[part], `${key} has ${part}`);
    assert.equal(isSpace(key), !universe.board, `${key}: Space is the universe with no board`);
    assert.equal(Boolean(boardRenderers(key)), Boolean(universe.board), `${key}: a board has renderers, the map has none`);
    for (const panel of ["fleet", "ship", "crew"]) assert.ok(universe.panels[panel].length, `${key} lists its ${panel} panel's sections`);
  }
  for (const name of [undefined, null, "", "unknown", "constructor", "__proto__"]) assert.equal(universeOf(name), UNIVERSES.space, String(name));
  assert.equal(statusWord("movies", "running"), "Rolling");
  assert.equal(statusWord("space", "running"), "Running");
  assert.equal(statusWord("business", "responding"), statusWord("space", "responding"), "a state a board does not rename keeps the model's label");
  assert.equal(UNIVERSES.movies.board.duration(1), CLAP_MS + UNIVERSES.movies.board.duration(-1), "Movies claps before it rolls in, not on the way out");
  assert.equal(UNIVERSES.business.board.duration(1), UNIVERSES.business.board.duration(-1));
});

test("panel eyebrows and meta lines are plain text, escaped where they are written", async () => {
  const state = await loadedState();
  const ship = { ...state.fleet.ships[0], name: "<b>&ship</b>" };
  for (const universe of Object.values(UNIVERSES)) {
    const { panels, words } = universe;
    assert.doesNotMatch(panels.crewEyebrow(ship, words), /&lt;|&amp;/, `${universe.key}: no markup in the crew eyebrow`);
    assert.match(panels.crewEyebrow(ship, words), /<b>&ship<\/b>/);
  }
});
