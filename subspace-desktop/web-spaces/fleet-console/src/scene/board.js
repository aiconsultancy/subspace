// The layout kit the Movies and Business boards share: a content column with
// responsive column counts and rows, and the cards, words, glyphs, meters,
// facts and timelines both draw with. Everything is drawn from theme tones
// with even borders; the scene only positions, the renderers paint.

import { formatDuration } from "../format.js";
import { taskTook, toneOf } from "../model.js";
import { universeOf } from "../universe.js";
import { fleetStatus } from "./landscape.js";

export const GAP = 16;
/** A mono font's advance per pixel of size: boxes around mono words are sized with it. */
const MONO_EM = 0.62;

/** The content column: narrower padding on a narrow stage. */
export function contentBox(W) {
  const pad = W < 560 ? 14 : 28;
  return { x: pad, y: W < 560 ? 14 : 24, w: Math.max(1, W - 2 * pad) };
}

/** Columns for `width`: `steps` are [minimum width, columns], widest first. */
export const columnsFor = (width, steps) => steps.find(([min]) => width >= min)?.[1] ?? 1;

/**
 * `count` cells in rows of `cols`, each row as tall as its tallest cell.
 * `heightOf(i, cellW)` measures cell i. Returns the cells' rects and the bottom.
 */
export function gridLayout(x, y, w, count, cols, gap, heightOf) {
  const across = Math.max(1, Math.min(cols, count));
  const cellW = (w - (across - 1) * gap) / across;
  const rects = [];
  let top = y;
  for (let start = 0; start < count; start += across) {
    const end = Math.min(count, start + across);
    let h = 0;
    for (let i = start; i < end; i += 1) h = Math.max(h, heightOf(i, cellW));
    for (let i = start; i < end; i += 1) rects.push([x + (i - start) * (cellW + gap), top, cellW, h]);
    top += h + gap;
  }
  return { rects, cellW, bottom: count ? top - gap : y };
}

/** Space left under a board's last card. */
export const END_PAD = 24;

/**
 * How much of the stage a board shows: its height above the footer band
 * that holds the tier stack and hints (`ctx.foot`). A board scrolls within it.
 */
export const boardView = (ctx) => Math.max(1, ctx.H - (ctx.foot ?? 0));

/** The width of a word set in the mono font. */
export const monoWidth = (text, size) => String(text).length * size * MONO_EM;

/** A title's size: `size`, or smaller down to `least` so `text` fits `width`, as the UI font's average advance says. */
export const fitSize = (text, width, size, least = 16) => Math.max(least, Math.min(size, width / Math.max(1, String(text).length * 0.56)));

/** A small capitalised label over a value or a section. */
export function eyebrow(list, text, x, y, o = {}) {
  return list.text(String(text).toUpperCase(), x, y, { size: 10, weight: 500, mono: true, color: o.color ?? ["muted", 1], max: o.max ?? null, align: o.align ?? "left" });
}

/** A card: fill and an even border, dashed for work that waits. */
export function card(list, [x, y, w, h], { stroke = ["line", 1], fill = ["pane", 1], r = 6, dash = null } = {}) {
  if (!dash) return list.rrect(x, y, w, h, r, { fill, stroke });
  list.rrect(x, y, w, h, r, { fill });
  return list.rrectOutline(x, y, w, h, r, stroke, 1, { dash });
}

/** A role's line drawing centred at (cx, cy), `size` pixels across. */
export function glyph(list, universe, role, cx, cy, size, color, w = 1.5) {
  const k = size / 24;
  for (const stroke of universeOf(universe).glyphs[role] ?? []) list.line(stroke.map((v, i) => (v - 12) * k + (i % 2 ? cy : cx)), color, w);
}

/** A role glyph in a square box outlined in its tone. */
export function glyphBox(list, universe, role, x, y, size, tone, r = 6) {
  list.rrect(x, y, size, size, r, { stroke: [tone, 1] });
  glyph(list, universe, role, x + size / 2, y + size / 2, size * 0.56, [tone, 1]);
}

/** A thin meter: the track in the line tone, the fraction in `tone`. */
export function meter(list, x, y, w, fraction, tone, h = 4) {
  list.rrect(x, y, w, h, h / 2, { fill: ["line", 1] });
  const f = Math.max(0, Math.min(1, Number(fraction) || 0));
  if (f > 0) list.rrect(x, y, Math.max(h, w * f), h, h / 2, { fill: [tone, 1] });
}

/**
 * Facts in a grid: an eyebrow over each value, `cols` across. `entries` are
 * [label, value, {mono, color}]. Returns the bottom.
 */
export function facts(list, x, y, w, entries, cols, gap = 12) {
  const cellW = (w - (cols - 1) * 16) / cols;
  entries.forEach(([label, value, o = {}], i) => {
    const cx = x + (i % cols) * (cellW + 16);
    const cy = y + Math.floor(i / cols) * (34 + gap);
    eyebrow(list, label, cx, cy + 10, { max: cellW });
    list.text(value, cx, cy + 28, { size: o.mono === false ? 14 : 13, mono: o.mono !== false, color: o.color ?? ["strong", 1], max: cellW });
  });
  return y + Math.ceil(entries.length / cols) * (34 + gap) - gap;
}

/** A line of words, each in its own tone, such as "1 running · 2 queued". */
export function tally(list, parts, x, y, o = {}) {
  return list.run(parts.map(([s, tone]) => ({ s, size: o.size ?? 11.5, weight: 500, mono: true, color: [tone, 1] })), x, y, { gap: o.gap ?? 4, max: o.max ?? null });
}

/** How a span of work reads in a tooltip and which tone draws it. */
export const spanTone = (span) => (span.live ? toneOf(span.task.status === "uncertain" ? "uncertain" : "running") : toneOf(span.task.status));

const TRACK_H = 14;
const TRACK_GAP = 6;

/** How tall a timeline with `rows` tracks is, axis included. */
export const timelineHeight = (rows) => rows * (TRACK_H + TRACK_GAP) + 14;

/**
 * A timeline: one labelled track per row from `from` to `to`, its spans
 * placed by time, and the axis under it. Rows are {label, spans} with spans
 * from outcomes.spans. Each span is a hit region for its task's tooltip.
 * Returns the bottom.
 */
export function timeline(list, x, y, w, rows, { from, to, labelW = 88, ticks, quarters = false }) {
  const tx = x + labelW + 10;
  const tw = Math.max(1, w - labelW - 10);
  const at = (t) => tx + ((t - from) / (to - from)) * tw;
  rows.forEach((row, i) => {
    const ry = y + i * (TRACK_H + TRACK_GAP);
    list.text(row.label, x, ry + TRACK_H / 2, { size: 12, color: ["fg", 1], base: "middle", max: labelW });
    list.rrect(tx, ry, tw, TRACK_H, 2, { fill: ["stage", 1], stroke: ["line", 1] });
    if (quarters) for (let q = 1; q < 4; q += 1) list.segment(tx + (tw * q) / 4, ry + 1, tx + (tw * q) / 4, ry + TRACK_H - 1, ["line", 1]);
    for (const span of row.spans) {
      const sw = Math.max(2, at(span.t1) - at(span.t0));
      const x0 = Math.min(at(span.t0), tx + tw - sw);
      const tone = spanTone(span);
      list.rrect(x0, ry + 2, sw, TRACK_H - 4, 1, { fill: [tone, 1], glow: span.live ? [tone, 0.6] : null });
      list.hit({ id: `span:${span.task.id}`, kind: "recent", ref: span.task, rect: [x0 - 2, ry, sw + 4, TRACK_H] });
    }
  });
  const axisY = y + rows.length * (TRACK_H + TRACK_GAP) + 10;
  ticks.forEach((label, i) => {
    const align = i === 0 ? "left" : i === ticks.length - 1 ? "right" : "center";
    list.text(label, tx + (tw * i) / (ticks.length - 1), axisY, { size: 10.5, mono: true, color: [i === ticks.length - 1 ? "accent" : "muted", 1], align });
  });
  return axisY + 4;
}

/**
 * The board when a fleet has not answered: a card with its name and why,
 * where the tier's header would be.
 */
export function emptyBoard(list, ctx) {
  const box = contentBox(ctx.W);
  card(list, [box.x, box.y, box.w, 96]);
  list.text(ctx.emptyTitle ?? "Fleet Console", box.x + 18, box.y + 34, { size: 19, weight: 650, color: ["strong", 1], max: box.w - 36 });
  list.text(ctx.emptyMessage ?? "Connecting to Stargate…", box.x + 18, box.y + 58, { size: 13, color: ["muted", 1], max: box.w - 36 });
  if (ctx.emptyDetail) list.text(ctx.emptyDetail, box.x + 18, box.y + 78, { size: 11.5, mono: true, color: ["muted", 1], max: box.w - 36 });
}

/** The git line under a branch: "+3 ahead · 7 files · PR #318 open". */
export function gitLine(git, pr) {
  const parts = [];
  if (git?.ahead) parts.push(`+${git.ahead} ahead`);
  if (git?.behind) parts.push(`${git.behind} behind`);
  if (git) parts.push(git.changedFiles ? `${git.changedFiles} file${git.changedFiles === 1 ? "" : "s"}` : "clean");
  if (pr) parts.push(`PR #${pr.number} ${pr.state}`);
  return parts.join(" · ");
}

/** A subagent as a chip says it: its title, and how long since it last changed when known. */
export const subagentText = (sub, now) => (sub.updatedAt === null ? sub.title : `${sub.title} · ${formatDuration(now - sub.updatedAt)}`);

/** A pull request's tone by state. */
export const prTone = (state) => ({ open: "green", merged: "magenta", closed: "red" })[state] ?? "muted";

/** "21m · 54m ago": how long an outcome took and how long ago it ended, as far as known. */
export function tookAgo(task, now) {
  const took = taskTook(task);
  const end = task.finishedAt ?? task.updatedAt;
  return [took !== null ? formatDuration(took) : null, Number.isFinite(end) ? `${formatDuration(now - end)} ago` : null].filter(Boolean).join(" · ");
}

/**
 * A fleet on a landscape board: its status line, the state its lamp or
 * status shows (null while it connects) and its data when it answered.
 */
export function landscapeEntry(fleet, universe) {
  const status = fleetStatus(fleet, universe);
  const data = status.bad ? null : fleet.state.fleet;
  const state = status.bad ? "unreachable" : !data ? null : status.busy > 0 ? "running" : "idle";
  return { status, state, data };
}

/** "2 of 3 answering": how many fleets a landscape board can read. */
export function answering(fleets, universe) {
  const reachable = fleets.filter((fleet) => landscapeEntry(fleet, universe).data).length;
  return `${reachable} of ${fleets.length} answering`;
}
