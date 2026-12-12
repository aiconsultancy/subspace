import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CREWBAR_BUDGET, crewBar, crewPanel, fleetPanel, marksThatFit, shipPanel, tooltip } from "../src/inspector.js";
import { universeOf } from "../src/universe.js";
import { esc, issueTiles } from "../src/html.js";
import { crewContext, describeTier } from "../src/effects.js";
import { sampleResolve } from "../src/sample.js";
import { loadedState, NOW } from "./fixtures.js";

const EVIL = '<img src=x onerror="alert(1)">';

function model(state, issues = {}) {
  const answers = new Map(sampleResolve(["FLT-212", "FLT-205", "FLT-198"]).map((answer) => [answer.identifier, answer]));
  return {
    fleet: state.fleet,
    ships: state.ships,
    now: NOW,
    unavailableSince: state.unavailableSince,
    issues: { enabled: true, idsFor: () => ["FLT-212"], get: (id) => answers.get(id) ?? null, canOpen: true, ...issues },
  };
}

test("the fleet panel shows the admiral, host, uptimes, versions, flags, ships and issues", async () => {
  const html = fleetPanel(model(await loadedState()));
  for (const text of ["Rear admiral", "Kirrin", "Host", "/var/lib/stargate", "VM uptime", "9d 4h 12m", "Stargate uptime", "2d 6h 0m", "0.18.2", "1.4.7", "1.3.4", "Feature flags", "Quota watch", "Ships", "Galactica", "Idle watch", "Issues in flight", "FLT-212"]) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /default on/, "a flag that differs from its default is marked");
  assert.match(html, /<span class="tag">03:30<\/span>/, "a flag's value is shown");
  assert.match(html, /data-issue="FLT-212"/);
});

test("the ship panel shows the captain, queue, crew and features; an unavailable ship says why", async () => {
  const state = await loadedState();
  const html = shipPanel(model(state), "galactica");
  for (const text of ["Captain", "Adama", "Queue", "Crew", "Starbuck", "Ship features", "Steer thread follow-ups"]) assert.ok(html.includes(text), text);
  const down = shipPanel(model(state), "resolute");
  assert.match(down, /Crew status unavailable/);
  assert.match(down, /gateway socket stopped answering/);
  assert.match(shipPanel(model(state), "nowhere"), /Ship not found/);
});

test("ship summaries leave repository names to the crew checkout's Git section", async () => {
  const state = await loadedState();
  const summary = state.fleet.ships.find((ship) => ship.id === "galactica");
  summary.repository = "example-org/assigned-repo";
  const m = model(state);
  assert.doesNotMatch(fleetPanel(m), /assigned-repo/);
  assert.doesNotMatch(shipPanel(m, "galactica"), /assigned-repo|No GitHub repository/);
  assert.match(crewPanel(m, "galactica", "starbuck"), /example-org\/subspace/);
});

test("the crew panel shows task, live status, git, pull request, projects, queue, subagents and outcomes", async () => {
  const html = crewPanel(model(await loadedState()), "galactica", "starbuck");
  for (const text of ["Current task", "Live status: observed", "Implementing", "feat/flt-212-tier-warp", "a3f91c2", "origin/main · 6 ahead · 0 behind", "3 changed files", "example-org/subspace", "#81", "draft", "Projects", "stargate", "Queued", "Subagents", "explore · path builder", "Recent outcomes", "Theme tones for the fleet board"]) {
    assert.ok(html.includes(text), text);
  }
  const tali = crewPanel(model(await loadedState()), "endeavour", "tali");
  assert.match(tali, /Live status: not checked/);
});

test("API text is escaped everywhere it appears", async () => {
  const state = await loadedState();
  const ships = structuredClone(state.ships);
  const member = ships.galactica.crewMembers[0];
  member.name = EVIL;
  member.contexts[0].current.summary = EVIL;
  member.contexts[0].git.branch = EVIL;
  const fleet = { ...state.fleet, name: EVIL };
  const m = { ...model(state), fleet, ships };
  for (const html of [fleetPanel(m), shipPanel(m, "galactica"), crewPanel(m, "galactica", "starbuck"), tooltip(m, { kind: "crew", ship: "galactica", crew: "starbuck" })]) {
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  }
  assert.equal(esc(`"'<>&`), "&quot;&#39;&lt;&gt;&amp;");
});

test("the last outcome has a compact preview and full formatted task text", async () => {
  const state = await loadedState();
  const member = state.ships.galactica.crewMembers[0];
  const context = member.contexts[0];
  const summary = [
    "# Repair the relay",
    "",
    "1. **Check** the `relay-status` output.",
    "   - Keep FEATURE__FLAG__DEFAULT visible.",
    "2. Record the result.",
    "",
    "This outcome has enough detail to read in the expanded inspector. The preview leaves more room for the Git and project sections below.",
    "",
    "```text",
    "online",
    EVIL,
    "````",
    "",
    "Finished.",
  ].join("\n");
  context.lastOutcome = { ...context.current, summary, status: "completed" };
  context.current = null;
  const html = crewPanel(model(state), "galactica", "starbuck");
  assert.match(html, /No current task\.<\/p><\/section><section class="sec"><h3>Last outcome<\/h3>/);
  assert.match(html, /<details class="task-disclosure" data-task-text="outcome:[^"]+">/);
  const preview = html.match(/<summary[^>]*>(.*?)<\/summary>/s)?.[1];
  assert.match(preview, /Repair the relay.*Show full text/);
  assert.doesNotMatch(preview, /Finished|<strong>/);
  assert.match(html, /<ol><li><strong>Check<\/strong> the <code>relay-status<\/code> output\.<ul><li>Keep FEATURE__FLAG__DEFAULT visible\.<\/li><\/ul><\/li><li>Record the result\.<\/li><\/ol>/);
  assert.match(html, /<pre><code>online\n&lt;img[^\n]+&gt;<\/code><\/pre><p>Finished\.<\/p>/);
  assert.doesNotMatch(html, /<img/);
});

test("task hover cards preserve formatting and keep long tasks brief", async () => {
  const state = await loadedState();
  const context = state.ships.galactica.crewMembers[0].contexts[0];
  const summary = [
    "# Repair the relay",
    "",
    "- **Check** the `relay-status` output.",
    "- Keep the *pilot* online.",
    "",
    EVIL,
    "",
    "Detailed rollout notes. ".repeat(30),
    "End of the task.",
  ].join("\n");
  context.current.summary = summary;
  const m = model(state);
  for (const hit of [
    { kind: "ctx", ref: context },
    { kind: "recent", ref: { ...context.current, summary } },
    { kind: "crew", ship: "galactica", crew: "starbuck" },
  ]) {
    const html = tooltip(m, hit);
    assert.match(html, /<p class="task-heading"><strong>Repair the relay<\/strong><\/p>/);
    assert.match(html, /<ul><li><strong>Check<\/strong> the <code>relay-status<\/code> output\.<\/li><li>Keep the <em>pilot<\/em> online\.<\/li><\/ul>/);
    assert.match(html, /&lt;img/);
    assert.doesNotMatch(html, /<img|End of the task|task-disclosure/);
    assert.match(html, /Full task in the agent's details/);
  }
  assert.match(tooltip(m, { kind: "ctx", ref: { project: "Relay" } }), /No task/);
});

test("issue tiles: available ones are buttons with glyphs; others degrade to quiet rows", () => {
  const get = (id) => ({ "FLT-212": sampleResolve(["FLT-212"])[0], "ABC-1": { identifier: "ABC-1", state: "signed-out" } })[id] ?? null;
  const html = issueTiles(["FLT-212", "ABC-1", "ABC-2"], get, true);
  assert.match(html, /<button class="tile" type="button" data-issue="FLT-212" aria-label="Open FLT-212 in Issues, Tier warp/);
  assert.match(html, /class="glyph t-yellow"/);
  assert.match(html, /In Progress/);
  assert.match(html, /Sign in to Issues/);
  assert.match(html, /ABC-2<\/span><span>Checking…/);
  assert.doesNotMatch(issueTiles(["FLT-212"], get, false), /<button/);
  assert.equal(issueTiles([], get, true), "");
});

test("tooltips cover every hit kind", async () => {
  const m = model(await loadedState());
  assert.match(tooltip(m, { kind: "ship", ship: "galactica" }), /Click to warp in/);
  assert.match(tooltip(m, { kind: "ship", ship: "resolute" }), /stopped answering/);
  assert.match(tooltip(m, { kind: "admiral" }), /Rear admiral Kirrin/);
  assert.match(tooltip(m, { kind: "captain", ship: "pegasus" }), /Captain Garner/);
  assert.match(tooltip(m, { kind: "sub", name: "explore" }), /Subagent/);
  const recent = m.ships.galactica.crewMembers[0].contexts[0].recent[0];
  assert.match(tooltip(m, { kind: "recent", ref: recent }), /took 52m/);
});

test("chat context for a crew member: useful, bounded, and free of endpoints and tokens", async () => {
  const state = await loadedState();
  const value = crewContext(state.fleet, state.ships, { level: 2, ship: "galactica", crew: "starbuck" }, ["FLT-212"], NOW);
  // Subspace adds the Space title, so the label does not repeat it.
  assert.equal(value.label, "Starbuck on Galactica");
  for (const text of ["Ship: Galactica", "Task: Fleet bridge canvas", "Phase: Implementing", "Branch: feat/flt-212-tier-warp", "Pull request: #81", "Issues: FLT-212", "(observed live)"]) {
    assert.ok(value.content.includes(text), text);
  }
  assert.doesNotMatch(value.content, /token|https?:\/\/|Bearer/i);
  assert.ok(new TextEncoder().encode(value.content).length <= 8192 && value.label.length <= 100);
  assert.equal(crewContext(state.fleet, state.ships, { level: 1, ship: "galactica" }, [], NOW), null);
});

test("each tier has an accessible description", async () => {
  const state = await loadedState();
  assert.match(describeTier(state.fleet, state.ships, { level: 0 }), /Fleet colonial-fleet: 5 ships, 4 available/);
  assert.match(describeTier(state.fleet, state.ships, { level: 1, ship: "galactica" }), /5 crew members/);
  assert.match(describeTier(state.fleet, state.ships, { level: 1, ship: "resolute" }), /unavailable/);
  assert.match(describeTier(state.fleet, state.ships, { level: 2, ship: "galactica", crew: "helo" }), /uncertain/);
  assert.match(describeTier(null, {}, { level: 0 }), /Waiting/);
});

test("the admiral and captain sections open Activity by registration ID, escaped", async () => {
  const state = await loadedState();
  const fleetHtml = fleetPanel(model(state));
  assert.match(fleetHtml, new RegExp(`data-activity="${state.fleet.admiral.id}"[^>]*data-activity-role="rear_admiral"`));
  const ship = state.fleet.ships.find((entry) => entry.id === "galactica");
  assert.match(shipPanel(model(state), "galactica"), new RegExp(`data-activity="${ship.captain.id}"[^>]*data-activity-role="captain"`));
  assert.match(shipPanel(model(state), "resolute"), /data-activity=/, "an unreachable ship's captain still has its activity");
  const hostile = structuredClone(state);
  hostile.fleet.admiral = { ...hostile.fleet.admiral, id: EVIL, name: EVIL };
  const html = fleetPanel(model(hostile));
  assert.ok(!html.includes(EVIL));
  assert.ok(html.includes(`data-activity="${esc(EVIL)}"`));
});

test("a ship row's crew bar stays within its budget at any crew size", async () => {
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  const rules = css.split("\n").filter((line) => line.startsWith(".crewbar") || line.includes(" .crewbar"));
  assert.ok(rules.some((rule) => /^\.crewbar \{[^}]*max-width: var\(--bar\)/.test(rule)), "the stylesheet holds the bar to the budget");
  assert.ok(rules.every((rule) => !/\d+px/.test(rule.replace(/min-width: 3px|border: 1px/g, ""))), "and keeps no copies of the sizes");
  for (const universe of ["movies", "business"]) {
    const mark = universeOf(universe).board.crewMark;
    const fit = marksThatFit(mark);
    assert.ok(fit * mark.w + (fit - 1) * mark.gap <= CREWBAR_BUDGET, `${universe}: ${fit} marks fit`);
    assert.ok((fit + 1) * mark.w + fit * mark.gap > CREWBAR_BUDGET, `${universe}: one more would not`);
    assert.match(crewBar(universe, []), new RegExp(`style="--bar:${CREWBAR_BUDGET}px;--mark-w:${mark.w}px;--mark-h:${mark.h}px;--mark-gap:${mark.gap}px;--mark-r:${mark.r}px"`), `${universe}: the bar carries its sizes`);
  }
  const state = await loadedState();
  const crew = state.ships.galactica.crewMembers;
  const team = (n) => Array.from({ length: n }, (_, i) => ({ ...crew[i % crew.length], id: `m${i}` }));
  for (const universe of ["movies", "business"]) {
    const fit = marksThatFit(universeOf(universe).board.crewMark);
    assert.equal((crewBar(universe, team(fit)).match(/<i /g) ?? []).length, fit, `${universe}: a mark each while they fit`);
    const big = crewBar(universe, team(20));
    assert.match(big, /class="crewbar sum"/, `${universe}: a summary for 20`);
    const shares = [...big.matchAll(/class="s-(\w+)" style="flex-grow:(\d+)"/g)].map(([, state, n]) => [state, Number(n)]);
    assert.equal(shares.reduce((sum, [, n]) => sum + n, 0), 20, "every member counted once");
    assert.deepEqual(shares.map(([state]) => state), ["running", "uncertain", "queued", "idle"], "in a fixed order");
    const ships = { ...state.ships, galactica: { ...state.ships.galactica, crewMembers: team(20) } };
    const html = fleetPanel({ ...state, ships, now: NOW, universe, issues: { enabled: false, idsFor: () => [] } });
    assert.match(html, /class="crewbar sum"/, `${universe}: the fleet panel's row uses it`);
  }
});
