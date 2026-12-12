// The Movies board: a production, its sets and runners drawn as slates,
// film strips and Dailies, and the film roll between them. Opening a tier
// snaps the slate's clapstick shut before the roll carries you in; going back
// rolls the other way with no clap. Reduced motion dissolves instead.

import { clamp, easeOut } from "../../camera.js";
import { lookup } from "../../model.js";
import { UNIVERSES } from "../../universe.js";
import { emptyBoard } from "../board.js";
import { createList } from "../list.js";
import { productionTier } from "./production.js";
import { runnerTier } from "./runner.js";
import { setTier } from "./set.js";
import { studioTier } from "./studio.js";

const { clapMs: CLAP_MS } = UNIVERSES.movies.board;
const RAIL = 22;
const HOLE_STEP = 22;
const ROLL_PX = 48;

function tier(list, ctx, selection) {
  if (!ctx.fleet) return emptyBoard(list, ctx);
  const clap = ctx.clap ?? null;
  if (selection.level === 0) return productionTier(list, ctx, clap);
  const { ship, member } = lookup(ctx.fleet, ctx.ships, selection);
  if (!ship) return emptyBoard(list, ctx);
  if (selection.level === 1) return setTier(list, ctx, ship, ctx.fleet.ships.indexOf(ship), clap);
  if (member) runnerTier(list, ctx, ship, member, clap);
  else emptyBoard(list, { ...ctx, emptyTitle: ship.name, emptyMessage: "Reading the set…", emptyDetail: "" });
}

/** The film's edges, scrolling with the roll. */
function rails(ctx, progress, dir) {
  const list = createList();
  const offset = (dir * progress * HOLE_STEP * 4) % HOLE_STEP;
  for (const x of [0, ctx.W - RAIL]) {
    list.rrect(x, 0, RAIL, ctx.H, 0, { fill: ["strong", 1] });
    for (let y = -HOLE_STEP + offset; y < ctx.H + HOLE_STEP; y += HOLE_STEP) list.rrect(x + 6, y, 9, 12, 2, { fill: ["stage", 1] });
  }
  return list.items;
}

/**
 * The layers between two tiers. Going in, the parent's clapstick snaps shut
 * over the first CLAP_MS, then the film rolls up to the child; coming back
 * it rolls down with no clap. `place(selection, dx, dy, alpha, extra)` draws a tier.
 */
export function filmRoll(warp, ctx, t, place) {
  const elapsed = t - warp.t0;
  const from = warp.dir > 0 ? warp.parent : warp.child;
  const to = warp.dir > 0 ? warp.child : warp.parent;
  if (ctx.reduced) {
    const ease = easeOut(clamp(elapsed / warp.dur));
    return [place(from, 0, 0, 1 - ease), place(to, 0, 0, ease)];
  }
  const clapMs = warp.dir > 0 ? CLAP_MS : 0;
  if (elapsed < clapMs) return [place(from, 0, 0, 1, { clap: clamp(elapsed / clapMs) })];
  const progress = clamp((elapsed - clapMs) / (warp.dur - clapMs));
  const ease = easeOut(progress);
  const distance = ROLL_PX * warp.dir;
  return [
    place(from, 0, -distance * ease, 1 - ease),
    place(to, 0, distance * (1 - ease), ease),
    { transform: { s: 1, tx: 0, ty: 0 }, alpha: 0.8 * Math.sin(Math.PI * progress), items: rails(ctx, progress, warp.dir) },
  ];
}

export const moviesBoard = Object.freeze({ landscape: (list, ctx) => studioTier(list, ctx, ctx.clap ?? null), tier, transition: filmRoll });
