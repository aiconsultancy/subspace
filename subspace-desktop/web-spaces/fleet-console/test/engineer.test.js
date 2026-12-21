import assert from "node:assert/strict";
import test from "node:test";

import { isFleet, isValidEvent } from "../src/contract.js";
import { engineerOf } from "../src/engineer.js";
import { fleetPanel } from "../src/inspector.js";
import { ENGINEER_FIXTURES, withEngineer } from "./engineer-fixtures.js";
import { loadedState, NOW } from "./fixtures.js";

async function panel(name, universe = "space") {
  const state = await loadedState();
  const fleet = withEngineer(state.fleet, name);
  return fleetPanel({ ...state, fleet, now: NOW, universe });
}

function engineerHtml(html) {
  const start = html.indexOf("<h3>Engineer");
  if (start < 0) return null;
  const section = html.lastIndexOf("<section", start);
  return html.slice(section, html.indexOf("</section>", start));
}

test("the Engineer field never makes an otherwise valid fleet invalid", async () => {
  const { fleet } = await loadedState();
  for (const name of Object.keys(ENGINEER_FIXTURES)) {
    const data = withEngineer(fleet, name);
    assert.equal(isFleet(data), true, name);
    assert.equal(isValidEvent("fleet", data), true, name);
  }
});

test("each wire form reads as what the gateway means", () => {
  const kind = (name) => engineerOf(withEngineer({}, name)).kind;
  assert.equal(kind("absent"), "absent");
  for (const name of ["unavailable", "snapshotUnavailable"]) assert.equal(kind(name), "unavailable", name);
  for (const name of ["invalidEnvelope", "unsupportedVersion", "notAnObject"]) assert.equal(kind(name), "invalid", name);
  for (const name of ["healthy", "canaryRunning", "canaryHalted", "deferredWithChoice", "malformedFields"]) assert.equal(kind(name), "status", name);
});

test("an older gateway shows no Engineer section and no error", async () => {
  for (const universe of ["space", "movies", "business"]) assert.equal(engineerHtml(await panel("absent", universe)), null, universe);
});

test("unavailable and invalid status never reads as healthy", async () => {
  for (const name of ["unavailable", "snapshotUnavailable", "invalidEnvelope", "unsupportedVersion", "notAnObject"]) {
    const html = engineerHtml(await panel(name));
    assert.ok(html, name);
    assert.doesNotMatch(html, /Healthy/, name);
  }
  assert.match(engineerHtml(await panel("unavailable")), /unavailable/);
  assert.match(engineerHtml(await panel("invalidEnvelope")), /could not be read/);
});

test("health is healthy only when the document says ok with ok true, and false stays failing without labels", async () => {
  assert.match(engineerHtml(await panel("healthy")), /Healthy/);
  const failing = engineerHtml(await panel("failingWithoutLabels"));
  assert.match(failing, /Failing/);
  assert.doesNotMatch(failing, /Healthy/);
  for (const name of ["staleHealth", "nullHealth", "canaryRunning", "malformedFields"]) assert.doesNotMatch(engineerHtml(await panel(name)), /Healthy/, name);
  assert.match(engineerHtml(await panel("staleHealth")), /Not checked recently/);
  assert.match(engineerHtml(await panel("nullHealth")), /Unknown/);
});

test("a running canary shows the proposed revision, active work and the targets as supplied", async () => {
  const html = engineerHtml(await panel("canaryRunning"));
  assert.match(html, new RegExp(`${"a".repeat(12)}</span> → <span class="mono">${"b".repeat(12)}`));
  assert.match(html, /applying/);
  assert.match(html, /canary-deploy/);
  assert.match(html, /wave 1/);
  assert.match(html, /<dt>fleet-b<\/dt><dd><span class="tag">pending/);
  assert.match(html, /plan-7/);
});

test("a halted canary shows the failure and drift and leaves fleet B as supplied", async () => {
  const html = engineerHtml(await panel("canaryHalted"));
  assert.match(html, /halted/);
  assert.match(html, /Failing<\/span> <span class="sub inline">api/);
  assert.match(html, /<dt>fleet-a<\/dt><dd><span class="tag tone t-red">failed/);
  assert.match(html, /<dt>fleet-b<\/dt><dd><span class="tag">pending/);
  assert.match(html, /Drift/);
  assert.match(html, /health failure/);
});

test("a deferred rollout names the operator's defer and the pending decision, with no control", async () => {
  const html = engineerHtml(await panel("deferredWithChoice"));
  assert.match(html, /Deferred by an operator/);
  assert.match(html, /D-00042-SUB/);
  assert.doesNotMatch(html, /<button|<input|<form/);
});

test("malformed fields show as unknown and are never invented", async () => {
  const html = engineerHtml(await panel("malformedFields"));
  assert.match(html, /<dt>api<\/dt><dd><span class="muted">Unknown<\/span> <span class="tag tone t-muted">Drift unknown/);
  assert.doesNotMatch(html, /Rollout .*fleet-a/);
  assert.doesNotMatch(html, /Waiting for a decision/);
});

test("every universe shows the same Engineer section", async () => {
  const space = engineerHtml(await panel("canaryRunning"));
  for (const universe of ["movies", "business"]) assert.equal(engineerHtml(await panel("canaryRunning", universe)), space, universe);
});

test("desired revisions are not proposals and incomplete work reports stay unknown", () => {
  for (const wave of [-1, 0.5]) {
    const engineer = {
      version: 1,
      components: { api: { running: "old", desired: "new", proposed: null } },
      rollout: { wave },
      nextUpdate: false,
      lastRun: null,
    };
    const { status } = engineerOf({ engineer });
    assert.equal(status.components[0].proposed, null);
    assert.equal(status.rollout.wave, null);
    assert.deepEqual(status.active, {});
    assert.deepEqual(status.next, {});
    assert.equal(status.last, null);
  }
});
