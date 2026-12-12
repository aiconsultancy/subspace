// Business, the Fleets tier: every engineering group this desktop reads, as
// a card with its status and a row per team showing its engineers.

import { crewView, shipCounts } from "../../model.js";
import { UNIVERSES } from "../../universe.js";
import { END_PAD, GAP, answering, card, columnsFor, contentBox, eyebrow, glyphBox, gridLayout, landscapeEntry } from "../board.js";
import { segments, statusPill } from "./parts.js";

const BUSINESS = UNIVERSES.business;

const TEAM_ROW = 34;

const cardHeight = (entry) => 96 + (entry.data?.ships.length ?? 0) * TEAM_ROW;

function groupCard(list, ctx, rect, fleet, entry) {
  const [x, y, w] = rect;
  const id = `fleet:${fleet.id}`;
  card(list, rect, { r: 8, stroke: [ctx.hover === id ? "accent" : entry.status.bad ? "red" : "line", 1] });
  list.hit({ id, kind: "fleet", fleet: fleet.id, rect });
  glyphBox(list, "business", "admiral", x + 14, y + 14, 32, entry.state === "running" ? "accent" : entry.status.bad ? "red" : "muted", 7);
  if (entry.state) statusPill(list, ctx, x + w - 14, y + 26, id, entry.state);
  list.text(fleet.name, x + 56, y + 36, { size: 17, weight: 650, color: ["strong", 1], max: Math.max(20, w - 200) });
  const host = entry.data ? `${entry.data.host.hostname} · Stargate ${entry.data.gateway.version}` : fleet.entry.endpoint;
  list.text(host, x + 14, y + 66, { size: 11.5, mono: true, color: ["muted", 1], max: w - 28 });
  list.text(entry.status.text, x + 14, y + 84, { size: 12, color: [entry.status.tone === "accent" ? "fg" : entry.status.tone, 1], max: w - 28 });
  (entry.data?.ships ?? []).forEach((ship, i) => {
    const ry = y + 96 + i * TEAM_ROW;
    const detail = fleet.state.ships[ship.id];
    list.segment(x + 14, ry, x + w - 14, ry, ["line", 1]);
    list.text(ship.name, x + 14, ry + 21, { size: 12.5, color: [ship.available ? "fg" : "red", 1], max: w * 0.3 });
    const counts = shipCounts(ship, detail);
    list.text(ship.available ? `${counts.busy}/${counts.people} busy` : "Unavailable", x + w - 14, ry + 21, { size: 11, mono: true, color: ["muted", 1], align: "right", max: 96 });
    const states = ship.available ? (detail?.crewMembers.map((member) => crewView(member).state) ?? []) : [];
    if (states.length) segments(list, x + 14 + w * 0.32, ry + 14, w * 0.68 - 124, states);
  });
}

/** The Fleets tier. `ctx.fleets`: [{id, name, entry, state, connection}]. */
export function officeTier(list, ctx) {
  const words = BUSINESS.words;
  const fleets = ctx.fleets ?? [];
  const box = contentBox(ctx.W);
  const entries = fleets.map((fleet) => landscapeEntry(fleet, "business"));
  card(list, [box.x, box.y, box.w, 86], { r: 8 });
  eyebrow(list, "Fleet Console", box.x + 16, box.y + 26);
  list.text(words.fleets, box.x + 16, box.y + 56, { size: 24, weight: 700, color: ["strong", 1], max: box.w * 0.55 });
  const summary = `${answering(fleets, "business")}${ctx.sample ? " · sample data" : ""}`;
  list.text(summary, box.x + box.w - 16, box.y + 56, { size: 12, mono: true, color: ["muted", 1], align: "right", max: box.w * 0.4 });
  const top = box.y + 86 + GAP;
  const grid = gridLayout(box.x, top, box.w, fleets.length, columnsFor(box.w, [[1000, 3], [560, 2], [0, 1]]), 12, (i) => cardHeight(entries[i]));
  fleets.forEach((fleet, i) => groupCard(list, ctx, grid.rects[i], fleet, entries[i]));
  if (!fleets.length) list.text(`No ${words.fleets.toLowerCase()} yet`, box.x, top + 20, { size: 13, color: ["muted", 1] });
  list.extent = (fleets.length ? grid.bottom : top + 30) + END_PAD;
}
