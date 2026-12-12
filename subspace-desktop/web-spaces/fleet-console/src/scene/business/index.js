// The Business board: an engineering group, its teams and engineers drawn
// as cards on dotted paper, and a horizontal panel slide between them. Going
// in, the org chart's line draws down into the card you opened. Reduced
// motion dissolves instead, with no line.

import { clamp, easeOut } from "../../camera.js";
import { lookup } from "../../model.js";
import { emptyBoard } from "../board.js";
import { createList } from "../list.js";
import { engineerTier } from "./engineer.js";
import { groupTier } from "./group.js";
import { officeTier } from "./office.js";
import { paper } from "./parts.js";
import { teamTier } from "./team.js";

const SLIDE_PX = 32;
const DROP = 26;

function tier(list, ctx, selection) {
  if (!ctx.fleet) return emptyBoard(list, ctx);
  if (selection.level === 0) return groupTier(list, ctx);
  const { ship, member } = lookup(ctx.fleet, ctx.ships, selection);
  if (!ship) return emptyBoard(list, ctx);
  if (selection.level === 1) return teamTier(list, ctx, ship);
  if (member) engineerTier(list, ctx, ship, member);
  else emptyBoard(list, { ...ctx, emptyTitle: ship.name, emptyMessage: "Reading the team…", emptyDetail: "" });
}

/** The hit id of the node `child` opens from its parent tier. */
export function childId(child) {
  if (child.level === 0) return `fleet:${child.fleet}`;
  if (child.level === 1) return `ship:${child.ship}`;
  return `crew:${child.ship}:${child.crew}`;
}

/** The org chart's line, drawn `progress` of the way from above the opened card down through it. */
function orgLine(rect, progress) {
  const list = createList();
  const [x, y, , h] = rect;
  const cx = x + rect[2] / 2;
  const length = DROP + h;
  list.segment(cx, y - DROP, cx, y - DROP + length * progress, ["accent", 1], 1.5, { glow: ["accent", 0.5] });
  return list.items;
}

/**
 * The layers between two tiers: the panels slide sideways and cross-fade;
 * going in, the line draws down into the opened card as its tier leaves.
 * `place(selection, dx, dy, alpha)` draws a tier.
 */
export function panelSlide(warp, ctx, t, place) {
  const progress = clamp((t - warp.t0) / warp.dur);
  const ease = easeOut(progress);
  const from = warp.dir > 0 ? warp.parent : warp.child;
  const to = warp.dir > 0 ? warp.child : warp.parent;
  const distance = ctx.reduced ? 0 : SLIDE_PX * warp.dir;
  const leaving = place(from, -distance * ease, 0, 1 - ease);
  const layers = [leaving, place(to, distance * (1 - ease), 0, ease)];
  if (ctx.reduced || warp.dir < 0) return layers;
  const target = leaving.hits.find((hit) => hit.id === childId(warp.child) && hit.rect);
  if (target) layers.push({ transform: { s: 1, tx: 0, ty: 0 }, alpha: 1 - ease * ease, items: orgLine(target.rect, Math.min(1, ease * 1.6)) });
  return layers;
}

export const businessBoard = Object.freeze({ background: paper, landscape: officeTier, tier, transition: panelSlide });
