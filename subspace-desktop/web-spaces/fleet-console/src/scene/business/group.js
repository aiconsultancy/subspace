// Business, the fleet tier: the engineering group, its head of engineering
// and the host's load across the top, the org chart down to a card per
// team, and the Delivery chart.

import { formatPercent, formatUptime } from "../../format.js";
import { captainLine, crewView, fleetBusy, officerLine, shipCounts, shipState } from "../../model.js";
import { countText, doneSince, startOfDay } from "../../outcomes.js";
import { crewCount, UNIVERSES } from "../../universe.js";
import { END_PAD, GAP, card, columnsFor, contentBox, eyebrow, glyphBox, gridLayout, meter, tally, unansweredCard } from "../board.js";
import { delivery, engineerRow, segments, statusPill } from "./parts.js";

const BUSINESS = UNIVERSES.business;

/** Column counts for team cards: four, then two, then one. */
export const TEAM_COLUMNS = [[960, 4], [520, 2], [0, 1]];
const ROW_H = 36;
/** The gap between the header and the teams that the org chart's lines cross. */
export const ORG_GAP = 26;

function groupCard(list, rect, fleet, title) {
  const [x, y, w] = rect;
  card(list, rect, { r: 8 });
  eyebrow(list, BUSINESS.words.fleet, x + 16, y + 26, { max: w - 32 });
  list.text(title, x + 16, y + 54, { size: 24, weight: 700, color: ["strong", 1], max: w - 32 });
  const facts = [["Host", fleet.host.hostname], ["Up", formatUptime(fleet.host.uptimeSec)], ["Stargate", fleet.gateway.version], ["OpenCode", fleet.gateway.opencodeVersion ?? "—"]];
  const cw = (w - 44) / 2;
  facts.forEach(([label, value], i) => {
    list.run([{ s: label, size: 11.5, weight: 400, mono: true, color: ["muted", 1] }, { s: value, size: 11.5, weight: 500, mono: true, color: ["fg", 1] }], x + 16 + (i % 2) * (cw + 12), y + 80 + Math.floor(i / 2) * 18, { gap: 6, max: cw });
  });
}

/** The queue line under an officer: running, waiting, done and failed jobs. */
export function queueTally(list, person, x, y, max) {
  const queue = person.queue ?? {};
  tally(list, [
    ["Queue ", "muted"], [`${(queue.running ?? 0) + (queue.responding ?? 0)}`, "accent"], ["running ·", "muted"],
    [`${queue.queued ?? 0}`, "yellow"], ["waiting ·", "muted"], [`${queue.done ?? 0}`, "green"], ["done ·", "muted"],
    [`${queue.failed ?? 0}`, "red"], ["failed", "muted"],
  ], x, y, { max });
}

/**
 * A card for an officer: their glyph, role, name and line, status and
 * queue. When their ship is not `available` nothing they last said is
 * shown as live: the status is Unavailable and the queue unknown.
 */
export function officerCard(list, ctx, rect, { id, role, label, person, line, hit, available = true }) {
  const [x, y, w, h] = rect;
  const state = available ? person.activity : "unreachable";
  const running = state === "running";
  card(list, rect, { r: 8, stroke: [ctx.hover === id ? "accent" : running ? "accent" : "line", 1] });
  list.hit({ id, ...hit, rect });
  glyphBox(list, "business", role, x + 16, y + 16, 40, role === "captain" ? "blue" : running ? "accent" : "muted", 8);
  statusPill(list, ctx, x + w - 16, y + 30, id, state, { since: available ? person.since : null });
  eyebrow(list, label, x + 68, y + 26, { max: w - 200 });
  list.text(person.name, x + 68, y + 45, { size: 16, weight: 650, color: ["strong", 1], max: w - 84 });
  list.text(line, x + 68, y + 61, { size: 11, mono: true, color: ["muted", 1], max: w - 84 });
  list.segment(x + 16, y + h - 34, x + w - 16, y + h - 34, ["line", 1]);
  if (available) queueTally(list, person, x + 16, y + h - 14, w - 32);
  else list.text("Queue unknown", x + 16, y + h - 14, { size: 11.5, mono: true, color: ["muted", 1], max: w - 32 });
}

function hostCard(list, rect, host) {
  const [x, y, w] = rect;
  card(list, rect, { r: 8 });
  eyebrow(list, "Host load", x + 16, y + 28);
  const memory = host.memory.totalBytes ? 1 - host.memory.availableBytes / host.memory.totalBytes : 0;
  [["CPU", host.cpu.usage], ["Memory", memory]].forEach(([label, fraction], i) => {
    const ry = y + 54 + i * 26;
    list.text(label, x + 16, ry + 4, { size: 12.5, color: ["fg", 1] });
    meter(list, x + 84, ry, w - 84 - 60, fraction ?? 0, "accent", 5);
    list.text(fraction === null ? "—" : formatPercent(fraction), x + w - 16, ry + 5, { size: 11.5, mono: true, color: ["fg", 1], align: "right" });
  });
}

/** How tall a team card is with `people` engineers. */
export const teamCardHeight = (ship, people) => (ship.available ? 152 + people * ROW_H + 26 : 110);

/** Completed work today across `members`, as shown: "23", or "23+" when older outcomes may be missing. */
export const doneToday = (members, now) => countText(doneSince("business", members, startOfDay(now), now));

function teamCard(list, ctx, rect, ship, detail) {
  const [x, y, w, h] = rect;
  const words = BUSINESS.words;
  const id = `ship:${ship.id}`;
  const state = shipState(ship, detail);
  card(list, rect, { r: 8, stroke: [ctx.hover === id ? "accent" : state === "uncertain" ? "orange" : ship.available ? "line" : "red", 1] });
  list.hit({ id, kind: "ship", ship: ship.id, rect });
  glyphBox(list, "business", "captain", x + 12, y + 12, 28, "blue");
  statusPill(list, ctx, x + w - 12, y + 26, id, state);
  list.text(ship.name, x + 48, y + 32, { size: 16, weight: 650, color: ["strong", 1], max: Math.max(20, w - 160) });
  const captain = ship.captain;
  if (!ship.available) return unansweredCard(list, ctx, rect, ship, { errorY: 64, footY: 14 });
  const members = detail?.crewMembers ?? [];
  const counts = shipCounts(ship, detail);
  list.run([{ s: captain.name, size: 13, weight: 500, color: ["strong", 1] }, { s: `· ${words.captain}`, size: 12, weight: 400, color: ["muted", 1] }], x + 12, y + 62, { gap: 5, max: w - 24 });
  const running = captain.activity === "running";
  list.text(`${captainLine(captain, counts.busy)}`, x + 12, y + 78, { size: 11, mono: true, color: [running ? "accent" : "muted", 1], max: w - 24 });
  const views = members.map(crewView);
  segments(list, x + 12, y + 94, w - 24, views.length ? views.map((view) => view.state) : ["unprovisioned"]);
  list.text(detail ? `${counts.busy} of ${crewCount(counts.people, "business")} busy` : "Reading the team…", x + 12, y + 118, { size: 11.5, color: ["muted", 1], max: w - 24 });
  list.segment(x + 12, y + 132, x + w - 12, y + 132, ["line", 1]);
  members.forEach((member, i) => engineerRow(list, ctx, [x + 12, y + 138 + i * ROW_H, w - 24, ROW_H - 2], ship, member, views[i]));
  list.text(`${counts.queued} waiting · ${doneToday(members, ctx.now)} ${BUSINESS.terms.today.toLowerCase()}`, x + 12, y + h - 12, { size: 11, mono: true, color: ["muted", 1], max: w - 24 });
}

/** The org chart: a line down from the header, a bus over the first row and a line down to each of its cards. */
function orgChart(list, top, rects, cols) {
  const first = rects.slice(0, cols);
  if (!first.length) return;
  const mid = top + ORG_GAP / 2;
  const centres = first.map(([x, , w]) => x + w / 2);
  const from = (centres[0] + centres.at(-1)) / 2;
  list.segment(from, top, from, mid, ["hair", 1]);
  if (centres.length > 1) list.segment(centres[0], mid, centres.at(-1), mid, ["hair", 1]);
  for (const cx of centres) list.segment(cx, mid, cx, top + ORG_GAP, ["hair", 1]);
}

/** The fleet tier. */
export function groupTier(list, ctx) {
  const fleet = ctx.fleet;
  const words = BUSINESS.words;
  const box = contentBox(ctx.W);
  const admiral = fleet.admiral;
  const three = box.w >= 1000;
  const sideW = three ? 286 : box.w;
  const headH = 112;
  const rects = three
    ? { group: [box.x, box.y, sideW, headH], head: [box.x + sideW + 16, box.y, box.w - 2 * sideW - 32, headH], host: [box.x + box.w - sideW, box.y, sideW, headH] }
    : { group: [box.x, box.y, box.w, headH], head: [box.x, box.y + headH + GAP, box.w, headH], host: [box.x, box.y + 2 * (headH + GAP), box.w, 106] };
  groupCard(list, rects.group, fleet, ctx.title ?? fleet.name);
  if (admiral) {
    officerCard(list, ctx, rects.head, { id: "admiral", role: "admiral", label: words.admiral, person: admiral, line: officerLine(admiral, fleetBusy(fleet, ctx.ships)), hit: { kind: "admiral" } });
  }
  hostCard(list, rects.host, fleet.host);
  const top = rects.host[1] + rects.host[3];
  const cols = columnsFor(box.w, TEAM_COLUMNS);
  const grid = gridLayout(box.x, top + ORG_GAP, box.w, fleet.ships.length, cols, 12, (i) => teamCardHeight(fleet.ships[i], ctx.ships[fleet.ships[i].id]?.crewMembers.length ?? 0));
  orgChart(list, top, grid.rects, cols);
  fleet.ships.forEach((ship, i) => teamCard(list, ctx, grid.rects[i], ship, ctx.ships[ship.id]));
  const rows = fleet.ships.map((ship) => ({ label: ship.name, members: ship.available ? (ctx.ships[ship.id]?.crewMembers ?? []) : [], available: ship.available }));
  const bottom = delivery(list, ctx, box.x, grid.bottom + 16, box.w, rows);
  list.extent = bottom + END_PAD;
}
