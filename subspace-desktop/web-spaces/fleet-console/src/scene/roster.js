// Movies and Business show the same fleet selections as flat roster cards.
import { clamp, easeOut } from "../camera.js";
import { crewView, labelOf, lookup, shipCounts, shipState, toneOf } from "../model.js";
import { plural } from "../format.js";
import { createList } from "./list.js";
import { roleGlyph, wordsFor } from "../universe.js";

const MARGIN = 28;
const GAP = 10;
const RAIL = 22;
const HOLE_STEP = 22;

function perforations(list, x, y, count, vertical = false) {
  for (let i = 0; i < count; i += 1) {
    const offset = i * HOLE_STEP;
    list.rrect(x + (vertical ? 0 : offset), y + (vertical ? offset : 0), vertical ? 9 : 12, vertical ? 12 : 7, 2, { fill: ["stage", 1] });
  }
}

function slateTop(ctx) {
  return clamp(Math.round(ctx.H * 0.12), 32, 90);
}

function heading(list, ctx, title) {
  const y = slateTop(ctx);
  const w = Math.max(1, ctx.W - 2 * MARGIN);
  if (ctx.universe === "business") {
    list.rrect(MARGIN, y, w, 62, 4, { fill: ["pane", 1], stroke: ["line", 1] });
    list.rrect(MARGIN, y, 4, 62, 2, { fill: ["accent", 1] });
    list.text(title, MARGIN + 18, y + 34, { size: 19, weight: 650, color: ["strong", 1], base: "middle", max: w - 42 });
    return;
  }
  list.rrect(MARGIN, y, w, 62, 4, { fill: ["pane", 1], stroke: ["line", 1] });
  list.segment(MARGIN + 1, y + 17, MARGIN + w - 1, y + 17, ["line", 1]);
  for (let x = MARGIN + 13; x < MARGIN + w - 8; x += 22) {
    list.segment(x - 6, y + 16, x, y + 2, ["yellow", 0.62], 4);
  }
  list.text(title, MARGIN + 14, y + 46, { size: 19, weight: 650, color: ["strong", 1], max: w - 28 });
}

function mark(list, universe, role, x, y, tone) {
  for (const stroke of roleGlyph(universe, role)) {
    list.line(stroke.map((value, i) => value - 12 + (i % 2 ? y : x)), [tone, 1], 1.5);
  }
}

function drawCard(list, ctx, card, rect, hot) {
  const [x, y, w, h] = rect;
  const compact = h < 47 || w < 105;
  const tone = toneOf(card.state);
  const showRole = !compact && card.role;
  const titleX = x + (showRole ? 41 : 12);
  list.rrect(x, y, w, h, 5, { fill: [hot ? "select" : "pane", 1], stroke: [hot ? "accent" : "line", 1] });
  if (showRole) mark(list, ctx.universe, card.role, x + 20, y + h / 2, card.role === "admiral" ? (ctx.universe === "movies" ? "yellow" : "accent") : "fg");
  if (card.state) list.disk(x + w - 11, y + 11, 3, { fill: [tone, 1] });
  list.text(card.title, titleX, y + (compact ? h / 2 : h / 2 - 8), { size: compact ? 11 : 13, weight: 650, base: "middle", max: x + w - 19 - titleX });
  if (!compact && card.detail) list.text(card.detail, titleX, y + h / 2 + 11, { size: 11, color: ["muted", 1], base: "middle", max: x + w - 12 - titleX });
  if (card.hit) list.hit({ ...card.hit, rect });
}

function roster(list, ctx, cards, offset) {
  if (!cards.length) return;
  const top = slateTop(ctx) + offset;
  const width = Math.max(1, ctx.W - 2 * MARGIN);
  const columns = Math.min(cards.length, Math.max(1, Math.floor((width + GAP) / 160)));
  const rows = Math.ceil(cards.length / columns);
  const cellW = (width - (columns - 1) * GAP) / columns;
  const cellH = clamp((ctx.H - top - 108 - (rows - 1) * GAP) / rows, 27, 92);
  if (ctx.universe === "movies") {
    list.rrect(MARGIN, top - 12, width, 8, 2, { fill: ["line", 1] });
    perforations(list, MARGIN + 5, top - 12, Math.floor(width / HOLE_STEP));
  } else {
    list.segment(MARGIN, top - 8, MARGIN + width, top - 8, ["line", 1]);
  }
  for (const [i, card] of cards.entries()) {
    const x = MARGIN + (i % columns) * (cellW + GAP);
    const y = top + Math.floor(i / columns) * (cellH + GAP);
    if (y + cellH > ctx.H - 18) break; // The inspector offers the full roster at every size.
    drawCard(list, ctx, card, [x, y, cellW, cellH], Boolean(card.hit && ctx.hover === card.hit.id));
  }
}

function lead(list, ctx, card) {
  const rect = [MARGIN, slateTop(ctx) + 77, Math.max(1, ctx.W - MARGIN * 2), 58];
  drawCard(list, ctx, card, rect, Boolean(card.hit && ctx.hover === card.hit.id));
}

function fleetRoster(list, ctx) {
  const { fleet } = ctx;
  const words = wordsFor(ctx.universe);
  heading(list, ctx, ctx.title ?? fleet.name);
  const director = fleet.admiral;
  if (director) lead(list, ctx, { title: director.name, detail: words.admiral, role: "admiral", state: director.activity, hit: { id: "admiral", kind: "admiral" } });
  const cards = fleet.ships.map((ship) => {
    const detail = ctx.ships[ship.id];
    const counts = shipCounts(ship, detail);
    const summary = ship.available ? `${counts.busy} of ${counts.people} ${words.crew.toLowerCase()} busy` : "Unavailable";
    const lead = ship.captain.name === ship.name ? words.captain : ship.captain.name;
    return { title: ship.name, detail: `${lead} · ${summary}`, role: "captain", state: shipState(ship, detail), hit: { id: `ship:${ship.id}`, kind: "ship", ship: ship.id } };
  });
  roster(list, ctx, cards, director ? 155 : 83);
}

function teamRoster(list, ctx, ship) {
  const words = wordsFor(ctx.universe);
  heading(list, ctx, ship.name);
  const actor = ship.captain;
  lead(list, ctx, { title: actor.name, detail: words.captain, role: "captain", state: ship.available ? actor.activity : "unreachable", hit: { id: "captain", kind: "captain", ship: ship.id } });
  const detail = ctx.ships[ship.id];
  if (!ship.available || !detail?.crewMembers.length) {
    const message = !ship.available ? `${words.runner} status unavailable` : detail ? `No ${words.crew.toLowerCase()} on this ${words.ship.toLowerCase()}` : `Reading ${words.crew.toLowerCase()}…`;
    list.text(message, MARGIN, slateTop(ctx) + 168, { color: ["muted", 1], max: ctx.W - 2 * MARGIN });
    return;
  }
  roster(list, ctx, detail.crewMembers.map((member) => {
    const view = crewView(member);
    return { title: view.name, detail: labelOf(view.state), role: "crew", state: view.state, hit: { id: `crew:${ship.id}:${view.id}`, kind: "crew", ship: ship.id, crew: view.id } };
  }), 155);
}

export function buildRosterTier(list, ctx, selection) {
  const words = wordsFor(ctx.universe);
  if (selection.level === -1) {
    heading(list, ctx, words.fleets);
    roster(list, ctx, (ctx.fleets ?? []).map((fleet) => ({
      title: fleet.name, detail: fleet.state.fleet ? plural(fleet.state.fleet.ships.length, words.ship.toLowerCase()) : "Waiting for data",
      hit: { id: `fleet:${fleet.id}`, kind: "fleet", fleet: fleet.id },
    })), 83);
    return;
  }
  if (!ctx.fleet) {
    heading(list, ctx, ctx.emptyTitle ?? "Fleet Console");
    list.text(ctx.emptyMessage ?? "Connecting to Stargate…", MARGIN, slateTop(ctx) + 92, { color: ["muted", 1], max: ctx.W - 2 * MARGIN });
    return;
  }
  if (selection.level === 0) return fleetRoster(list, ctx);
  const { ship, member } = lookup(ctx.fleet, ctx.ships, selection);
  if (!ship) return;
  if (selection.level === 1) return teamRoster(list, ctx, ship);
  if (!member) return;
  const view = crewView(member);
  heading(list, ctx, view.name);
  lead(list, ctx, { title: words.runner, detail: labelOf(view.state), role: "crew", state: view.state });
  roster(list, ctx, view.contexts.map((context) => ({
    title: context.project ?? "Default project", detail: context.git?.branch ?? labelOf(context.activity) ?? "",
  })), 155);
}

/** A directional film roll with a short overlap. Reduced motion uses a dissolve. */
export function moviesLayers(warp, ctx, t, layer) {
  const progress = clamp((t - warp.t0) / warp.dur);
  const ease = easeOut(progress);
  const from = warp.dir > 0 ? warp.parent : warp.child;
  const to = warp.dir > 0 ? warp.child : warp.parent;
  const distance = ctx.reduced ? 0 : 48 * warp.dir;
  const layers = [
    layer(from, -distance * ease, 1 - ease),
    layer(to, distance * (1 - ease), ease),
  ];
  if (ctx.reduced) return layers;
  const list = createList();
  const offset = (warp.dir * progress * HOLE_STEP * 4) % HOLE_STEP;
  for (const x of [0, ctx.W - RAIL]) {
    list.rrect(x, 0, RAIL, ctx.H, 0, { fill: ["strong", 1] });
    perforations(list, x + 6, -HOLE_STEP + offset, Math.ceil(ctx.H / HOLE_STEP) + 2, true);
  }
  return [...layers, { transform: { s: 1, tx: 0, ty: 0 }, alpha: 0.8 * Math.sin(Math.PI * progress), items: list.items }];
}
