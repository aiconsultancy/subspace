// Movies pieces every tier uses: the slate with its clapstick, lamps, the
// monitor that shows one person, film strips with their perforations, and
// the Dailies.

import { formatDuration } from "../../format.js";
import { labelOf, toneOf } from "../../model.js";
import { HALF_DAY_MS } from "../../outcomes.js";
import { statusWord, UNIVERSES } from "../../universe.js";
import { card, eyebrow, facts, fitSize, glyphBox, monoWidth, tally, timeline, timelineHeight } from "../board.js";

const MOVIES = UNIVERSES.movies;

export const CLAP_H = 22;
const HOLE_STEP = 19;
/** The side panel next to a slate: the director's monitor, the actor, what is rolling. */
export const SIDE_W = 372;

/** A lamp's word: the Movies status in capitals. */
export const lampWord = (state) => statusWord("movies", state).toUpperCase();

/**
 * The clapstick across the top of a slate: fg stripes on the stage tone. It
 * stands open by `open` (0 shut, 1 fully open) about its left hinge; the
 * right end lifts at most 28 px however wide the slate is.
 */
function clapstick(list, x, y, w, open) {
  const length = w - 2;
  const angle = -open * Math.min(0.2, 28 / Math.max(1, length));
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const hx = x + 1;
  const hy = y + 1 + CLAP_H / 2;
  const at = (u, v) => [hx + u * cos - v * sin, hy + u * sin + v * cos];
  list.line([...at(0, 0), ...at(length, 0)], ["stage", 1], CLAP_H);
  for (let u = 4; u + 14 <= length; u += 30) list.line([...at(u, CLAP_H / 2), ...at(u + 14, -CLAP_H / 2)], ["fg", 0.88], 13);
}

/**
 * A slate: the clapstick, then the label and title on the left and the facts
 * in a grid. Narrow slates put the facts under the title. `clap` (0..1) is the
 * snap's progress while one runs: the stick starts open and falls shut.
 * Returns the bottom.
 */
export function slate(list, x, y, w, { label, title, titleSize = 28, entries, clap = null, minH = 0 }) {
  const wide = w >= 560;
  const titleW = wide ? Math.min(210, Math.max(150, w * 0.24)) : w - 36;
  const factsX = wide ? x + 18 + titleW + 20 : x + 18;
  const factsW = wide ? x + w - 18 - factsX : w - 36;
  const cols = factsW >= 420 ? 3 : 2;
  const factsTop = wide ? y + CLAP_H + 15 : y + CLAP_H + 36 + titleSize;
  const rows = Math.ceil(entries.length / cols);
  const bottom = Math.max(y + minH, y + CLAP_H + 30 + titleSize * 1.2, factsTop + rows * 46 - 12 + 16);
  card(list, [x, y, w, bottom - y], { r: 6 });
  clapstick(list, x, y, w, clap === null ? 0 : 1 - clap * clap);
  list.segment(x + 1, y + CLAP_H + 1, x + w - 1, y + CLAP_H + 1, ["line", 1]);
  eyebrow(list, label, x + 18, y + CLAP_H + 26, { max: titleW });
  list.text(title, x + 18, y + CLAP_H + 30 + titleSize, { size: fitSize(title, titleW, titleSize), weight: 700, color: ["strong", 1], max: titleW });
  if (wide) list.segment(factsX - 18, y + CLAP_H + 15, factsX - 18, bottom - 16, ["line", 1]);
  facts(list, factsX, factsTop, factsW, entries, cols);
  return bottom;
}

/**
 * A lamp: a dot and the word, boxed in its tone when `boxed`. ROLLING pulses
 * slowly unless motion is reduced. `x` is the right edge; returns the left.
 */
export function lamp(list, ctx, x, y, state, { since = null, boxed = true, size = 10.5 } = {}) {
  const tone = toneOf(state);
  const text = `${lampWord(state)}${since === null ? "" : ` ${formatDuration(ctx.now - since)}`}`;
  const w = monoWidth(text, size) + (boxed ? 26 : 13);
  const left = x - w;
  const rolling = state === "running" && !ctx.reduced;
  const pulse = rolling ? 0.6 + 0.4 * Math.cos(ctx.anim / 380) : 1;
  if (rolling) list.animate();
  if (boxed) list.rrect(left, y - 9.5, w, 19, 4, { fill: [tone, 0.14], stroke: [tone, 0.75] });
  list.disk(left + (boxed ? 10 : 4), y, 3, { fill: [tone, pulse], glow: rolling ? [tone, 0.5 * pulse] : null });
  list.text(text, left + (boxed ? 18 : 12), y, { size, mono: true, color: [tone, 1], base: "middle" });
  return left;
}

export const MONITOR_H = 132;

/**
 * A monitor for one person (the director or a set's actor) filling `rect`:
 * eyebrow and lamp, their glyph, name and line, and their job counts.
 */
export function monitor(list, ctx, [x, y, w, h], { label, role, person, line, hot = false }) {
  const state = person.activity;
  list.rrect(x, y, w, h, 10, { fill: ["pane", 1], stroke: [hot ? "accent" : "hair", 1] });
  card(list, [x + 10, y + 10, w - 20, h - 20], { fill: ["stage", 1] });
  const ix = x + 26;
  const iw = w - 52;
  eyebrow(list, label, ix, y + 38, { max: iw - 120 });
  lamp(list, ctx, ix + iw, y + 34, state, { since: person.since, boxed: false, size: 11 });
  glyphBox(list, "movies", role, ix, y + 52, 34, state === "idle" ? "muted" : toneOf(state), 7);
  list.text(person.name, ix + 44, y + 66, { size: 15, weight: 600, color: ["strong", 1], max: iw - 44 });
  list.text(line, ix + 44, y + 82, { size: 11.5, mono: true, color: ["muted", 1], max: iw - 44 });
  const queue = person.queue ?? {};
  tally(list, [
    [`${(queue.running ?? 0) + (queue.responding ?? 0)}`, "accent"], ["running ", "muted"],
    [`${queue.queued ?? 0}`, "yellow"], ["queued ", "muted"],
    [`${queue.done ?? 0}`, "green"], ["done ", "muted"],
    [`${queue.failed ?? 0}`, "red"], ["failed", "muted"],
  ], ix, y + Math.min(h - 26, 112), { max: iw });
}

/** Where a film strip's frames go, and how tall it is. */
export function stripLayout(x, y, w, count, frameH, minW, most = Infinity) {
  const across = Math.max(1, Math.min(count, most, Math.floor((w - 12 + 5) / (minW + 5))));
  const rows = Math.max(1, Math.ceil(count / across));
  const frameW = (w - 12 - (across - 1) * 5) / across;
  const h = 18 + rows * frameH + (rows - 1) * 5;
  const rects = Array.from({ length: count }, (_, i) => [x + 6 + (i % across) * (frameW + 5), y + 9 + Math.floor(i / across) * (frameH + 5), frameW, frameH]);
  return { rects, h };
}

/**
 * A strip of film: a band with a row of perforations above and below and
 * `count` frames between them, as many across as fit at `minW` and no more
 * than `most`. Returns the frames' rects and the strip's bottom.
 */
export function filmStrip(list, x, y, w, count, frameH, minW, most = Infinity) {
  const { rects, h } = stripLayout(x, y, w, count, frameH, minW, most);
  list.rrect(x, y, w, h, 3, { fill: ["line", 1] });
  for (const py of [y + 2.5, y + h - 6.5]) for (let px = x + 7; px + 8 <= x + w - 4; px += HOLE_STEP) list.rrect(px, py, 8, 4, 1, { fill: ["stage", 1] });
  return { rects, bottom: y + h };
}

/** A frame on a strip in a state's look: the running one lit, waiting work dashed. */
export function frame(list, rect, state, hot = false) {
  const tone = toneOf(state);
  list.rrect(...rect, 2, { fill: ["stage", 1] });
  if (state === "running") list.rrect(...rect, 2, { fill: [tone, 0.15] });
  card(list, rect, { fill: null, stroke: [hot ? "accent" : state === "idle" || state === "unprovisioned" ? "hair" : tone, 1], dash: state === "queued" ? [3, 3] : null, r: 2 });
}

const LEGEND = ["completed", "abandoned", "uncertain", "running"];

/** How tall the Dailies are for `rows` lanes. */
export const dailiesHeight = (rows) => 46 + timelineHeight(rows);

/**
 * The Dailies: takes over the last 12 hours, one lane per row, with a legend
 * when there is room. `rows` are {label, spans}. Returns the bottom.
 */
export function dailies(list, ctx, x, y, w, rows, caption, labelW = 88) {
  const word = MOVIES.terms.timeline;
  card(list, [x, y, w, dailiesHeight(rows.length)]);
  eyebrow(list, word, x + 16, y + 24, { color: ["fg", 1] });
  const legend = w >= 760;
  const captionX = x + 30 + monoWidth(word, 10) * 1.15;
  list.text(caption, captionX, y + 24, { size: 12.5, color: ["muted", 1], max: Math.max(40, x + w - (legend ? 380 : 16) - captionX) });
  if (legend) {
    let right = x + w - 16;
    for (const state of [...LEGEND].reverse()) {
      const name = (state === "running" ? statusWord("movies", state) : labelOf(state)).toLowerCase();
      right -= monoWidth(name, 11);
      list.text(name, right, y + 24, { size: 11, mono: true, color: ["muted", 1] });
      list.rrect(right - 14, y + 15, 9, 9, 1, { fill: [toneOf(state), 1] });
      right -= 28;
    }
  }
  timeline(list, x + 16, y + 38, w - 32, rows, { from: ctx.now - HALF_DAY_MS, to: ctx.now, labelW, ticks: ["−12h", "−9h", "−6h", "−3h", "now"] });
  return y + dailiesHeight(rows.length);
}
