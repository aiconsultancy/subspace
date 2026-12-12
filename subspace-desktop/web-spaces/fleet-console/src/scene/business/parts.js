// Business pieces every tier uses: the dotted paper, status pills that fade
// when a status changes, engineer segments, the Delivery chart and the
// engineer rows.

import { formatDuration } from "../../format.js";
import { toneOf } from "../../model.js";
import { HOUR_MS, hourly, moreSince } from "../../outcomes.js";
import { statusWord, UNIVERSES } from "../../universe.js";
import { axis, card, glyph, memberWhat, monoWidth, sectionHead } from "../board.js";
import { createList } from "../list.js";

const BUSINESS = UNIVERSES.business;

const DOT_STEP = 20;
const FADE_MS = 400;
const FADES_KEPT = 600;

/**
 * The dotted paper under every Business tier, kept in the board's memory
 * (`ctx.memory.paper`) per stage size when there is one.
 */
export function paper(ctx) {
  const key = `${ctx.W}x${ctx.H}`;
  const kept = ctx.memory?.paper;
  if (kept?.key === key) return kept.items;
  const list = createList();
  for (let y = DOT_STEP / 2; y < ctx.H; y += DOT_STEP) for (let x = DOT_STEP / 2; x < ctx.W; x += DOT_STEP) list.disk(x, y, 1, { fill: ["line", 1] });
  if (kept) Object.assign(kept, { key, items: list.items });
  return list.items;
}

/**
 * Status fades: when a node's status changes it fades in over FADE_MS, in
 * place. A node seen for the first time shows at once, as does everything
 * under reduced motion. Remembers the last status of at most FADES_KEPT nodes.
 */
export function createFades() {
  const seen = new Map();
  return {
    /** How far the status of `id` has faded in (0..1) at animation time `t`. */
    alpha(id, state, t, reduced) {
      if (reduced || !Number.isFinite(t)) return 1;
      const last = seen.get(id);
      if (!last) {
        if (seen.size >= FADES_KEPT) seen.clear();
        seen.set(id, { state, at: -Infinity });
        return 1;
      }
      if (last.state !== state) {
        last.state = state;
        last.at = t;
      }
      return Math.min(1, Math.max(0, (t - last.at) / FADE_MS));
    },
  };
}

/** The pill's colours for a state: running on the selection tone, the rest tinted by their own. */
function pillColours(state) {
  const tone = state === "idle" || state === "unprovisioned" ? "muted" : toneOf(state);
  return { tone, bg: state === "running" ? ["select", 1] : [tone, state === "idle" || state === "unprovisioned" ? 0.12 : 0.16] };
}

/**
 * What the Business board remembers between frames, made by the page and
 * passed in as `ctx.memory`: the status fades and the paper for the stage's
 * size. A new universe starts a new memory.
 */
export const createBusinessMemory = () => ({ fades: createFades(), paper: { key: "", items: [] } });

/**
 * A status pill, "● In progress · 6m", fading in when the status of `id`
 * changes (with the board's memory; without it, shown at once). `align`
 * anchors it at x. Returns nothing; the overlay measures it.
 */
export function statusPill(list, ctx, x, y, id, state, { since = null, align = "right", max = 200, size = 11 } = {}) {
  const alpha = ctx.memory?.fades.alpha(id, state, ctx.anim, ctx.reduced) ?? 1;
  if (alpha < 1) list.animate(y - 10, y + 10);
  const { tone, bg } = pillColours(state);
  const text = `${statusWord("business", state)}${since === null ? "" : ` · ${formatDuration(ctx.now - since)}`}`;
  list.pill(text, x, y, { size, h: 20, color: [tone, alpha], bg: [bg[0], bg[1] * alpha], dot: tone, align, max });
}

/** How wide a status pill is, as the overlay will draw it in the mono font. */
export const pillWidth = (state, since, now, size = 11) => monoWidth(`${statusWord("business", state)}${since === null ? "" : ` · ${formatDuration(now - since)}`}`, size) + 24;

/** One segment per engineer: running filled with the accent, idle filled with the line tone, the rest outlined. */
export function segments(list, x, y, w, states, h = 6) {
  const gap = 3;
  const sw = (w - gap * (states.length - 1)) / Math.max(1, states.length);
  states.forEach((state, i) => {
    const sx = x + i * (sw + gap);
    if (state === "running") list.rrect(sx, y, sw, h, 2, { fill: ["accent", 1] });
    else if (state === "idle") list.rrect(sx, y, sw, h, 2, { fill: ["line", 1] });
    else list.rrect(sx, y, sw, h, 2, { stroke: [state === "unprovisioned" ? "hair" : toneOf(state), 1] });
  });
}

/** A row for one engineer: their glyph in their tone, name, and what they are on. */
export function engineerRow(list, ctx, [x, y, w, h], ship, member, view) {
  const id = `crew:${ship.id}:${view.id}`;
  if (ctx.hover === id) list.rrect(x - 4, y, w + 8, h, 4, { fill: ["select", 1] });
  list.hit({ id, kind: "crew", ship: ship.id, crew: view.id, rect: [x - 4, y, w + 8, h] });
  const what = memberWhat(ctx, member, view);
  glyph(list, "business", "crew", x + 7, y + h / 2, 14, [what.tone === "muted" ? "muted" : what.tone, 1]);
  list.text(view.name, x + 22, y + h / 2 - 2, { size: 12, color: ["fg", 1], max: w - 22 });
  list.run([{ s: what.text, size: 10.5, weight: 500, mono: true, color: [what.tone, 1] }, { s: formatDuration(ctx.now - (view.since ?? ctx.now)), size: 10.5, weight: 500, mono: true, color: ["muted", 1] }], x + 22, y + h / 2 + 12, { gap: 6, max: w - 22 });
}

/** Delivery cell fill: more finished tasks, more green. */
const shade = (done) => (done === 0 ? 0 : done === 1 ? 0.2 : done === 2 ? 0.36 : done <= 4 ? 0.55 : 0.8);

export const DELIVERY_ROW = 22;

/** How tall the Delivery chart is for `rows` teams. */
export const deliveryHeight = (rows) => 54 + rows * DELIVERY_ROW + 22;

/**
 * The width of each of Delivery's twelve hour cells across `gw` pixels, and
 * the gap between them: 3 px, narrower when the chart is too narrow for it,
 * so no cell is ever less than zero wide.
 */
export function deliveryCells(gw) {
  const width = Math.max(0, gw);
  const gap = Math.min(3, width / 48);
  return { cellW: (width - 11 * gap) / 12, gap };
}

/**
 * The failed (red) and unconfirmed (orange) marks in a Delivery cell at
 * (cx, cy), `cellW` wide, as [tone, x, y, r]: side by side in the cell's
 * corner when it is wide enough, else stacked down its middle, always inside
 * the cell.
 */
export function cellMarks(cx, cy, cellW, { abandoned, uncertain }) {
  const tones = [abandoned && "red", uncertain && "orange"].filter(Boolean);
  if (!tones.length) return [];
  if (cellW >= 16) return tones.map((tone, i) => [tone, cx + cellW - 5 - i * 6, cy + 5, 2.5]);
  const r = Math.min(2.5, cellW / 2);
  return tones.map((tone, i) => [tone, cx + cellW / 2, cy + 5 + i * 7, r]);
}

/**
 * The Delivery chart: finished tasks per team per hour over the last 12
 * hours, failed and unconfirmed ones marked, the current hour outlined.
 * `rows` are {label, members, available}. A team that is not `available`
 * has empty, unknown cells and a dash for its total: the console cannot
 * read it, so it claims no number. Returns the bottom.
 */
export function delivery(list, ctx, x, y, w, rows) {
  const terms = BUSINESS.terms;
  card(list, [x, y, w, deliveryHeight(rows.length)], { r: 8 });
  const legend = w >= 820;
  sectionHead(list, x + 16, y + 24, terms.timeline, "Finished tasks per team per hour, last 12 hours", { stretch: 1.15, right: x + w - (legend ? 330 : 16) });
  if (legend) {
    let lx = x + w - 312;
    list.text("fewer", lx, y + 24, { size: 11, mono: true, color: ["muted", 1] });
    lx += 40;
    for (const alpha of [0.2, 0.55, 0.8]) {
      list.rrect(lx, y + 15, 12, 10, 2, { fill: ["green", alpha] });
      lx += 15;
    }
    list.text("more ·", lx + 2, y + 24, { size: 11, mono: true, color: ["muted", 1] });
    lx += 52;
    for (const [tone, word] of [["red", "failed"], ["orange", terms.look.toLowerCase()]]) {
      list.disk(lx + 3, y + 20, 3, { fill: [tone, 1] });
      list.text(word, lx + 10, y + 24, { size: 11, mono: true, color: ["muted", 1] });
      lx += 18 + monoWidth(word, 11);
    }
  }
  const labelW = Math.min(96, w * 0.2);
  const totalW = 104;
  const gx = x + 16 + labelW + 10;
  const gw = Math.max(12, x + w - 16 - totalW - 10 - gx);
  const { cellW, gap } = deliveryCells(gw);
  rows.forEach((row, r) => {
    const ry = y + 40 + r * DELIVERY_ROW;
    list.text(row.label, x + 16, ry + 9, { size: 12, color: ["fg", 1], base: "middle", max: labelW });
    if (row.available === false) {
      for (let i = 0; i < 12; i += 1) list.rrect(gx + i * (cellW + gap), ry, cellW, 18, 2, { fill: null, stroke: ["hair", 1] });
      list.text("—", x + w - 16, ry + 9, { size: 11, mono: true, color: ["muted", 1], align: "right", base: "middle", max: totalW });
      return;
    }
    const buckets = hourly(row.members, ctx.now, 12);
    buckets.forEach((bucket, i) => {
      const cx = gx + i * (cellW + gap);
      list.rrect(cx, ry, cellW, 18, 2, { fill: ["stage", 1], stroke: [i === 11 ? "accent" : "line", 1] });
      if (bucket.done) list.rrect(cx, ry, cellW, 18, 2, { fill: ["green", shade(bucket.done)] });
      for (const [tone, mx, my, mr] of cellMarks(cx, ry, cellW, bucket)) list.disk(mx, my, mr, { fill: [tone, 1] });
    });
    const done = buckets.reduce((sum, bucket) => sum + bucket.done, 0);
    const failed = buckets.reduce((sum, bucket) => sum + bucket.abandoned, 0);
    // Totals are lower bounds when retention may hide older outcomes in the window.
    const more = moreSince(row.members, ctx.now - 12 * HOUR_MS) ? "+" : "";
    list.text(`${done}${more}${failed ? ` · ${failed}${more} failed` : ""}`, x + w - 16, ry + 9, { size: 11, mono: true, color: ["muted", 1], align: "right", base: "middle", max: totalW });
  });
  axis(list, gx, y + 40 + rows.length * DELIVERY_ROW + 12, gw, ["−12h", "−9h", "−6h", "−3h", "now"]);
  return y + deliveryHeight(rows.length);
}
