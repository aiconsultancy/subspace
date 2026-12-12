// Composes one frame for the renderers: the background, the star field, one
// or two tier layers with their camera transforms and alpha, and the gate
// ring during a warp. Movies and Business draw boards instead of the map:
// their tiers can be taller than the stage and scroll, and each board has its
// own transition. The renderers only draw what this returns.

import { bracketOffset, introFrame, warpFrame } from "../camera.js";
import { focusFor } from "../layout.js";
import { createList, itemBand } from "./list.js";
import { buildFleetTier } from "./fleet.js";
import { buildShipTier } from "./ship.js";
import { buildCrewTier } from "./crew.js";
import { buildLandscapeTier } from "./landscape.js";
import { drawFrame } from "./common.js";
import { universeOf } from "../universe.js";
import { boardView } from "./board.js";
import { moviesBoard } from "./movies/index.js";
import { businessBoard } from "./business/index.js";

// The renderers of each universe's board, attached here where the scene is
// assembled; a universe with no board (Space) draws the map.
const RENDERERS = Object.freeze({ movies: moviesBoard, business: businessBoard });

/** The renderers of a universe's board, or null for the map. */
export const boardRenderers = (universe) => {
  const { key, board } = universeOf(universe);
  return board ? RENDERERS[key] : null;
};

/** A fresh memory for a universe's board between frames (Business keeps its fades and paper), or null. */
export const boardMemory = (universe) => boardRenderers(universe)?.memory?.() ?? null;

/** Draw one tier into a fresh list. `extra` overrides context fields (bracket, focus, hover). */
export function buildTier(selection, ctx, extra = {}) {
  const list = createList();
  const board = boardRenderers(ctx.universe);
  if (selection.level === -1) {
    (board?.landscape ?? buildLandscapeTier)(list, { ...ctx, ...extra });
    return list;
  }
  // Each tier draws its own fleet's data; only the streamed fleet has packets.
  const data = ctx.stateFor ? ctx.stateFor(selection) : null;
  const tierCtx = data
    ? { ...ctx, ...extra, fleet: data.fleet, ships: data.ships, unavailableSince: data.unavailableSince, packets: data.active ? ctx.packets : [], title: data.name, emptyTitle: data.name, emptyMessage: data.emptyMessage ?? ctx.emptyMessage, emptyDetail: data.emptyDetail ?? ctx.emptyDetail }
    : { ...ctx, ...extra };
  if (board) board.tier(list, tierCtx, selection);
  else if (!tierCtx.fleet) {
    drawFrame(list, tierCtx, tierCtx.emptyTitle ?? "Fleet Console", "[fleet]", tierCtx.emptyDetail ?? "");
    list.text(tierCtx.emptyMessage ?? "Connecting to Stargate…", ctx.W / 2, ctx.H / 2, { size: 13, weight: 500, color: ["muted", 1], align: "center", max: ctx.W - 48 });
  } else if (selection.level === 0) buildFleetTier(list, tierCtx);
  else if (selection.level === 1) buildShipTier(list, tierCtx, selection);
  else buildCrewTier(list, tierCtx, selection);
  return list;
}

const IDENTITY = Object.freeze({ s: 1, tx: 0, ty: 0 });

/** How far a board tier can scroll: its height less the board's view. */
const roomOf = (ctx, list) => Math.max(0, list.extent - boardView(ctx));

/** How far a board tier is scrolled, as `ctx.scroll(selection, room)` keeps it within its room. */
const scrollOf = (ctx, selection, list) => ctx.scroll?.(selection, roomOf(ctx, list)) ?? 0;

/** Hit regions moved with a layer. */
const offsetHits = (hits, dx, dy) =>
  dx || dy ? hits.map((hit) => (hit.rect ? { ...hit, rect: [hit.rect[0] + dx, hit.rect[1] + dy, hit.rect[2], hit.rect[3]] } : { ...hit, x: hit.x + dx, y: hit.y + dy })) : hits;

/** How far past the stage's edges a board still draws, for glows and the scroll's next step. */
const CULL_MARGIN = 48;

/** The items of a board tier scrolled by `scroll` that reach into a stage `H` tall. */
function inView(items, scroll, H) {
  const top = scroll - CULL_MARGIN;
  const bottom = scroll + H + CULL_MARGIN;
  return items.filter((item) => {
    const [y0, y1] = itemBand(item);
    return y1 >= top && y0 <= bottom;
  });
}

/** Whether anything that moves by itself on a board tier is in its view. */
const movesInView = (list, scroll, view) => list.animated && (list.moving ?? [[-Infinity, Infinity]]).some(([y0, y1]) => y1 >= scroll && y0 <= scroll + view);

/** A thin thumb at the stage's right edge while a tier is taller than the board's view. */
function scrollThumb(ctx, extent, scroll) {
  const list = createList();
  const view = boardView(ctx);
  const h = Math.min(view - 8, Math.max(28, (view * view) / extent));
  list.rrect(ctx.W - 7, 4 + ((view - 8 - h) * scroll) / (extent - view), 3, h, 1.5, { fill: ["muted", 0.45] });
  return list.items;
}

/**
 * A board's frame: its still background, then either the transition between
 * two tiers (each at its own scroll) or the tier at rest, scrolled, with its
 * hit regions, whether it moves by itself, how tall its view is and how far
 * it can scroll (`room`, 0 during a transition).
 */
function composeBoard(board, nav, ctx, t) {
  const frame = { space: false, layers: [], gate: null, vp: { x: ctx.W / 2, y: ctx.H / 2 }, tunnel: 0, velocity: 0, interactive: false, hits: [], animated: false, extent: 0, view: boardView(ctx), room: 0 };
  const background = board.background?.(ctx);
  if (background) frame.layers.push({ transform: IDENTITY, alpha: 1, items: background });
  if (nav.warp) {
    // `place` draws one tier for the transition, moved by (dx, dy) and faded to `alpha`.
    const place = (selection, dx, dy, alpha, extra = {}) => {
      const list = buildTier(selection, ctx, { hover: null, ...extra });
      const ty = dy - scrollOf(ctx, selection, list);
      return { transform: { s: 1, tx: dx, ty }, alpha, items: list.items, hits: offsetHits(list.hits, dx, ty) };
    };
    frame.layers.push(...board.transition(nav.warp, ctx, t, place));
    return frame;
  }
  // At rest only what reaches into the stage is drawn, and only a pulse or a
  // fade in view keeps frames coming.
  const list = buildTier(nav.sel, ctx);
  const scroll = scrollOf(ctx, nav.sel, list);
  frame.layers.push({ transform: { s: 1, tx: 0, ty: -scroll }, alpha: 1, items: inView(list.items, scroll, ctx.H) });
  if (list.extent > frame.view) frame.layers.push({ transform: IDENTITY, alpha: 1, items: scrollThumb(ctx, list.extent, scroll) });
  frame.interactive = true;
  frame.hits = offsetHits(list.hits, 0, -scroll);
  frame.animated = movesInView(list, scroll, frame.view);
  frame.extent = list.extent;
  frame.room = roomOf(ctx, list);
  return frame;
}

/** Node order of the parent tier, which decides where the focus node sits. */
function parentIds(parent, ctx) {
  if (parent.level === -1) return (ctx.fleets ?? []).map((fleet) => fleet.id);
  const data = ctx.stateFor ? ctx.stateFor(parent) : ctx;
  if (!data?.fleet) return [];
  if (parent.level === 0) return data.fleet.ships.map((ship) => ship.id);
  const detail = data.ships[parent.ship];
  return detail && data.fleet.ships.find((ship) => ship.id === parent.ship)?.available ? detail.crewMembers.map((member) => member.id) : [];
}

/**
 * @param {object} nav  the navigator's state
 * @param {object} ctx  scene context: W, H, now, clock, anim, reduced, dark, fleet, ships, packets, hover, scroll…
 * @param {number} t    animation time (performance.now)
 * @param {number} dt   seconds since the last frame
 */
export function composeFrame(nav, ctx, t, dt) {
  const board = boardRenderers(ctx.universe);
  if (board) return composeBoard(board, nav, ctx, t);
  const C = { x: ctx.W / 2, y: ctx.H / 2 };
  // The map moves all the time unless motion is reduced.
  const frame = { space: true, layers: [], gate: null, vp: C, tunnel: 0, velocity: 0, interactive: false, hits: [], animated: !ctx.reduced, extent: 0 };
  const warp = nav.warp;
  if (warp) {
    const F = focusFor(warp.parent, warp.child, ctx.W, ctx.H, parentIds(warp.parent, ctx), ctx.avoid ?? []);
    const wf = warpFrame(warp, t, F, ctx.W, ctx.H, ctx.reduced);
    frame.velocity = warp.lnPrev === null || ctx.reduced ? 0 : (wf.lnS - warp.lnPrev) / Math.max(dt, 0.001);
    warp.lnPrev = wf.lnS;
    frame.vp = wf.vp;
    frame.tunnel = wf.tunnel;
    frame.gate = wf.gate;
    if (wf.parent.alpha > 0.01) {
      const list = buildTier(warp.parent, ctx, { focus: warp.child, bracket: 0, hover: null });
      // Zoomed labels grow huge; let them go before the shapes do.
      const textAlpha = ctx.reduced ? wf.parent.alpha : wf.parent.alpha ** 3;
      frame.layers.push({ transform: wf.parent, alpha: wf.parent.alpha, textAlpha, items: list.items });
    }
    if (wf.child.alpha > 0.01) {
      const list = buildTier(warp.child, ctx, { bracket: ctx.reduced ? 0 : 24, hover: null });
      frame.layers.push({ transform: wf.child, alpha: wf.child.alpha, items: list.items });
    }
    return frame;
  }
  if (nav.intro !== null && !ctx.reduced) {
    const intro = introFrame(nav.intro, t, ctx.W, ctx.H);
    frame.velocity = intro.velocity;
    const list = buildTier(nav.sel, ctx, { bracket: intro.bracket, hover: null });
    frame.layers.push({ transform: intro.layer, alpha: intro.layer.alpha, items: list.items });
    return frame;
  }
  const list = buildTier(nav.sel, ctx, { bracket: bracketOffset(nav.landedAt, t, ctx.reduced) });
  frame.layers.push({ transform: { s: 1, tx: 0, ty: 0 }, alpha: 1, items: list.items });
  frame.interactive = true;
  frame.hits = list.hits;
  return frame;
}
