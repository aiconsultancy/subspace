import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRosterTier } from "../src/scene/roster.js";

/** The text one fleet's roster draws for a ship with `people` members, `busy` of them busy. */
function shipSummary(universe, busy, people) {
  const texts = [];
  const list = new Proxy({}, { get: (_, name) => (name === "text" ? (text) => texts.push(text) : () => {}) });
  const ship = { id: "lark", name: "Lark", available: true, captain: { name: "aurora-lark" }, crew: { people, busy, queued: 0 } };
  const ctx = { W: 1000, H: 640, universe, fleet: { name: "aurora", ships: [ship] }, ships: {} };
  buildRosterTier(list, ctx, { level: 0 });
  return texts.find((text) => text.startsWith("aurora-lark · "));
}

// The flat roster draws Movies and Business; Space has its own scene.
test("roster: a ship's crew count is singular for one member in Movies and Business", () => {
  assert.equal(shipSummary("movies", 1, 1), "aurora-lark · 1 of 1 runner busy");
  assert.equal(shipSummary("movies", 2, 4), "aurora-lark · 2 of 4 runners busy");
  assert.equal(shipSummary("business", 0, 1), "aurora-lark · 0 of 1 engineer busy");
  assert.equal(shipSummary("business", 3, 4), "aurora-lark · 3 of 4 engineers busy");
});
