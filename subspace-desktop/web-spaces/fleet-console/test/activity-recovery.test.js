import assert from "node:assert/strict";
import { test } from "node:test";

import { HttpError, readItemPart, readPagedItem } from "../src/api.js";
import { createActivityPanel } from "../src/activity-view.js";
import { createFleetManager } from "../src/fleet-manager.js";
import { toolItem } from "./activity-fixtures.js";
import { focusDocument, pagesOf } from "./activity-helpers.js";

const oldPages = pagesOf(toolItem("tool", 9, { content: [{ type: "text", text: "a".repeat(600 * 1024) }] }));
const newPages = pagesOf(toolItem("tool", 10, { content: [{ type: "text", text: "b".repeat(220 * 1024) }] }));
const version = { seq: oldPages[0].seq, pages: oldPages.length, bytes: oldPages[0].bytes };

function pageFrom(pages, page) {
  if (!pages[page]) throw new HttpError(404);
  return pages[page];
}

test("a whole activity read restarts when a newer item has fewer pages", async () => {
  const requested = [];
  let shrank = false;
  const whole = await readPagedItem(async (page) => {
    requested.push(page);
    if (page === newPages.length) shrank = true;
    return pageFrom(shrank ? newPages : oldPages, page);
  }, { item: "tool" });
  assert.equal(whole.seq, 10);
  assert.deepEqual(requested, [0, 1, 2, 3, 4, 0, 1, 2, 3]);
});

test("a missing later part restarts at page zero, and a missing start still means gone", async () => {
  const requested = [];
  const part = await readItemPart(async (page) => {
    requested.push(page);
    return pageFrom(newPages, page);
  }, { item: "tool", version, from: 8 });
  assert.deepEqual([part.seq, part.from, part.newer], [10, 0, true]);
  assert.deepEqual(requested, [8, 0, 1, 2, 3]);

  requested.length = 0;
  await assert.rejects(readItemPart(async (page) => {
    requested.push(page);
    throw new HttpError(404);
  }, { version, from: 8 }), { status: 404 });
  assert.deepEqual(requested, [8, 0]);
});

test("a paused activity subscription still follows fleet source changes", async () => {
  const entry = (token) => ({ id: "example", endpoint: "https://fleet.example.com", token });
  const streams = [];
  const changes = [];
  const manager = createFleetManager({
    entries: [entry("old")],
    createClient: (source) => ({ activity: async () => source.token }),
    createLive: ({ agents }) => {
      streams.push(agents);
      return { start() {}, stop() {}, setAgents: (next) => streams.push(next) };
    },
    setTimer: () => 0,
    clearTimer() {},
  });
  try {
    manager.activate("example");
    const handle = manager.watchActivity("example", "captain", {
      onReset: () => changes.push("reset"),
      onEnded: () => changes.push("ended"),
    });
    handle.pause();
    assert.deepEqual(streams.slice(-2), [["captain"], []]);
    manager.update([entry("new")]);
    assert.deepEqual(changes, ["reset"]);
    assert.deepEqual(streams.at(-1), ["captain"]);
    assert.equal(await handle.client.activity(), "new");
    handle.pause();
    manager.update([entry("")]);
    assert.deepEqual(changes, ["reset", "ended"]);
  } finally {
    manager.stop();
  }
});

test("activity status updates keep focus on the heading and Back control", () => {
  const doc = focusDocument();
  const panel = createActivityPanel({ doc });
  const view = { status: "loading", waiting: true, turns: [] };
  const officer = { name: "Example", role: "captain", live: false };
  panel.update(view, officer);
  panel.root.querySelector("h2").focus();
  panel.update({ ...view, waiting: false }, officer);
  assert.equal(doc.activeElement, panel.root.querySelector("h2"));

  panel.root.querySelector("[data-activity-close]").focus();
  panel.update({ ...view, status: "unavailable" }, officer);
  assert.equal(doc.activeElement, panel.root.querySelector("[data-activity-close]"));
});
