// Movies, the Fleets tier: a slate for every production this desktop reads,
// and a card per production with its sets on a strip of film.

import { shipCounts, shipState } from "../../model.js";
import { UNIVERSES } from "../../universe.js";
import { END_PAD, GAP, answering, card, columnsFor, contentBox, gridLayout, landscapeEntry } from "../board.js";
import { filmStrip, frame, lamp, slate, stripLayout } from "./parts.js";

const MOVIES = UNIVERSES.movies;

const FRAME_H = 40;
const FRAME_MIN_W = 96;

/** How tall a production's card is at `width`. */
function cardHeight(entry, width) {
  const ships = entry.data?.ships.length ?? 0;
  return 76 + (ships ? stripLayout(0, 0, width - 24, ships, FRAME_H, FRAME_MIN_W).h + 12 : 0);
}

function productionCard(list, ctx, [x, y, w, h], fleet, entry) {
  const id = `fleet:${fleet.id}`;
  const hot = ctx.hover === id;
  card(list, [x, y, w, h], { stroke: [hot ? "accent" : entry.status.bad ? "red" : "line", 1] });
  list.hit({ id, kind: "fleet", fleet: fleet.id, rect: [x, y, w, h] });
  const left = entry.state ? lamp(list, ctx, x + w - 12, y + 24, entry.state) : x + w - 12;
  list.text(fleet.name, x + 14, y + 30, { size: 18, weight: 650, color: ["strong", 1], max: Math.max(20, left - x - 26) });
  const host = entry.data ? `${entry.data.host.hostname} · Stargate ${entry.data.gateway.version}` : fleet.entry.endpoint;
  list.text(host, x + 14, y + 50, { size: 11.5, mono: true, color: ["muted", 1], max: w - 28 });
  list.text(entry.status.text, x + 14, y + 68, { size: 12, color: [entry.status.tone === "accent" ? "fg" : entry.status.tone, 1], max: w - 28 });
  if (!entry.data?.ships.length) return;
  const { rects } = filmStrip(list, x + 12, y + 80, w - 24, entry.data.ships.length, FRAME_H, FRAME_MIN_W);
  entry.data.ships.forEach((ship, i) => {
    const [fx, fy, fw, fh] = rects[i];
    const detail = fleet.state.ships[ship.id];
    frame(list, rects[i], shipState(ship, detail));
    list.text(ship.name, fx + 6, fy + 15, { size: 11, weight: 600, color: ["strong", 1], max: fw - 12 });
    const counts = shipCounts(ship, detail);
    list.text(ship.available ? `${counts.busy}/${counts.people} busy` : "Unavailable", fx + 6, fy + fh - 7, { size: 10.5, mono: true, color: [ship.available ? "muted" : "red", 1], max: fw - 12 });
  });
}

/** The Fleets tier. `ctx.fleets`: [{id, name, entry, state, connection}]. */
export function studioTier(list, ctx, clap) {
  const words = MOVIES.words;
  const fleets = ctx.fleets ?? [];
  const box = contentBox(ctx.W);
  const entries = fleets.map((fleet) => landscapeEntry(fleet, "movies"));
  const sets = entries.reduce((sum, entry) => sum + (entry.data?.ships.length ?? 0), 0);
  const facts = [
    ["Answering", answering(fleets, "movies")],
    [words.ships, String(sets)],
    ["Data", ctx.sample ? "Sample" : "Live"],
  ];
  const top = slate(list, box.x, box.y, box.w, { label: "Fleet Console", title: words.fleets, entries: facts, clap });
  const grid = gridLayout(box.x, top + GAP, box.w, fleets.length, columnsFor(box.w, [[720, 2], [0, 1]]), 12, (i, w) => cardHeight(entries[i], w));
  fleets.forEach((fleet, i) => productionCard(list, ctx, grid.rects[i], fleet, entries[i]));
  if (!fleets.length) list.text(`No ${words.fleets.toLowerCase()} yet`, box.x, top + GAP + 20, { size: 13, color: ["muted", 1] });
  list.extent = (fleets.length ? grid.bottom : top + GAP + 30) + END_PAD;
}
