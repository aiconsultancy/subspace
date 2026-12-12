// The boards' charts: Business's Delivery at any width, and timelines where
// work overlaps.

import assert from "node:assert/strict";
import { test } from "node:test";

import { HOUR_MS } from "../src/outcomes.js";
import { paintOrder, timeline } from "../src/scene/board.js";
import { cellMarks, delivery, deliveryCells } from "../src/scene/business/parts.js";
import { createList } from "../src/scene/list.js";
import { hitAt } from "../src/stage-input.js";
import { context, task, texts } from "./board-helpers.js";
import { NOW } from "./fixtures.js";

test("Delivery cells never go negative, and every mark sits inside its own hour's cell", () => {
  for (const gw of [-40, 0, 5, 12, 40, 108, 143, 144, 400, 900]) {
    const { cellW, gap } = deliveryCells(gw);
    assert.ok(cellW >= 0 && gap >= 0, `${gw}px: ${cellW} wide, ${gap} apart`);
    assert.ok(12 * cellW + 11 * gap <= Math.max(0, gw) + 1e-9, `${gw}px: the cells fit the chart`);
    for (const bucket of [{ abandoned: 1, uncertain: 1 }, { abandoned: 0, uncertain: 2 }, { abandoned: 1, uncertain: 0 }]) {
      for (const [, x, y, r] of cellMarks(100, 40, cellW, bucket)) {
        assert.ok(x - r >= 100 - 1e-9 && x + r <= 100 + cellW + 1e-9, `${gw}px: a mark at ${x}±${r} in a cell ${cellW} wide`);
        assert.ok(y - r >= 40 && y + r <= 58, `${gw}px: a mark within the cell's height`);
      }
    }
  }
  assert.equal(deliveryCells(900).gap, 3, "a wide chart keeps its 3px gaps");
  assert.deepEqual(cellMarks(0, 0, 40, { abandoned: 1, uncertain: 1 }).map(([tone, x]) => [tone, x]), [["red", 35], ["orange", 29]], "side by side in a wide cell, as before");

  // A 360px stage: an hour with both marks, and another with one.
  const members = [{ contexts: [context("a", [task("a", "abandoned", NOW - 20 * 60e3), task("u", "uncertain", NOW - 25 * 60e3), task("b", "uncertain", NOW - 6.5 * HOUR_MS)])] }];
  const list = createList();
  delivery(list, { now: NOW }, 15, 0, 330, [{ label: "Team", members }]);
  const cells = list.items.filter((item) => item.k === "rrect" && item.h === 18 && item.fill?.[0] === "stage");
  assert.equal(cells.length, 12);
  const marks = list.items.filter((item) => item.k === "disk" && ["red", "orange"].includes(item.fill?.[0]));
  assert.equal(marks.length, 3);
  for (const mark of marks) {
    const index = cells.findIndex((cell) => mark.x - mark.r >= cell.x - 1e-9 && mark.x + mark.r <= cell.x + cell.w + 1e-9);
    assert.ok([5, 11].includes(index), `the ${mark.fill[0]} mark lands in hour ${index}`);
  }
  const ticks = texts(list).filter((s) => /h$|^now$/.test(s));
  assert.deepEqual(ticks, ["−12h", "now"], "a narrow axis keeps only its ends");
  const wide = createList();
  delivery(wide, { now: NOW }, 0, 0, 900, [{ label: "Team", members }]);
  assert.deepEqual(texts(wide).filter((s) => /h$|^now$/.test(s)), ["−12h", "−9h", "−6h", "−3h", "now"]);
});

test("finished work stays visible and hoverable where it overlaps work in flight", () => {
  const from = NOW - 12 * HOUR_MS;
  const live = { task: { id: "live", status: "running" }, live: true, t0: from, t1: NOW };
  const long = { task: { id: "long", status: "completed" }, live: false, t0: NOW - 8 * HOUR_MS, t1: NOW - 2 * HOUR_MS };
  const short = { task: { id: "short", status: "abandoned" }, live: false, t0: NOW - 5 * HOUR_MS, t1: NOW - 4 * HOUR_MS };
  assert.deepEqual(paintOrder([short, live, long]).map((span) => span.task.id), ["live", "long", "short"]);
  const list = createList();
  timeline(list, 0, 0, 1210, [{ label: "Set", spans: [short, live, long] }], { from, to: NOW, labelW: 0, ticks: ["a", "b"] });
  const x = (t) => 10 + ((t - from) / (NOW - from)) * 1200;
  assert.equal(hitAt(list.hits, x(NOW - 4.5 * HOUR_MS), 7).id, "span:short", "the short take inside both answers");
  assert.equal(hitAt(list.hits, x(NOW - 6 * HOUR_MS), 7).id, "span:long");
  assert.equal(hitAt(list.hits, x(NOW - HOUR_MS), 7).id, "span:live", "the live span answers where nothing finished");
  const bars = list.items.filter((item) => item.k === "rrect" && item.h === 10);
  assert.deepEqual(bars.map((bar) => bar.fill[0]), ["accent", "green", "red"], "finished takes are painted over the live span");
});
